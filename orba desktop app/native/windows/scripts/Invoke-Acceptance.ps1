# Invoke-Acceptance.ps1 — runs the orba-native acceptance checks
# against the live desktop and writes a sign-off report.
#
#   powershell -ExecutionPolicy Bypass -File Invoke-Acceptance.ps1
#
# Starts the fixture window (a plain field and a password field),
# runs acceptance-driver.cjs against the real add-on, stops the
# fixture, and writes two files into .\out:
#
#   acceptance-report-<timestamp>.json   machine-readable results
#   acceptance-report-<timestamp>.md     human report with a
#                                        sign-off block
#
# Exit code: 0 when no check failed (skips and not-run checks are
# reported, not hidden), 1 when any check failed, 2 when the run
# could not start. Run Install-And-Build.ps1 first.
[CmdletBinding()]
param(
    [string]$OutDir = (Join-Path $PSScriptRoot 'out'),
    [switch]$SkipFixture
)

$ErrorActionPreference = 'Stop'

function Fail([string]$text) { throw "Invoke-Acceptance: $text" }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Fail 'node was not found on PATH. Run Install-And-Build.ps1 first.'
}
$addonNode = Join-Path $PSScriptRoot '..\build\node\orba_native.node'
$addonRelease = Join-Path $PSScriptRoot '..\build\Release\orba_native.node'
if (-not (Test-Path $addonNode) -and -not (Test-Path $addonRelease)) {
    Fail 'orba_native.node not found under build\. Run Install-And-Build.ps1 first.'
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# ---------------------------------------------------------------- fixture
$fixtureProcess = $null
if (-not $SkipFixture) {
    $fixture = Join-Path $PSScriptRoot 'fixtures\PasswordFieldFixture.ps1'
    Write-Host 'Starting the acceptance fixture window ...'
    $fixtureProcess = Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', $fixture) `
        -PassThru
    Start-Sleep -Seconds 3
}

# ---------------------------------------------------------------- driver
$driverOut = Join-Path $OutDir "driver-$stamp.json"
try {
    Write-Host 'Running acceptance checks against the live desktop ...'
    $raw = & node (Join-Path $PSScriptRoot 'acceptance-driver.cjs') 2>&1
    $driverExit = $LASTEXITCODE
    # The driver prints human lines first and one JSON document last;
    # the JSON document is everything from the final '{' block start.
    $text = ($raw | Out-String)
    $jsonStart = $text.LastIndexOf("`n{")
    if ($jsonStart -lt 0) { $jsonStart = $text.IndexOf('{') }
    if ($jsonStart -lt 0) { Fail "the acceptance driver produced no JSON report. Output was:`n$text" }
    $report = $text.Substring($jsonStart) | ConvertFrom-Json
    if ($report.fatal) { Fail "acceptance driver could not run: $($report.fatal)" }
} finally {
    if ($fixtureProcess -and -not $fixtureProcess.HasExited) {
        Stop-Process -Id $fixtureProcess.Id -Force -ErrorAction SilentlyContinue
    }
}

$report | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $OutDir "acceptance-report-$stamp.json") -Encoding UTF8

# ---------------------------------------------------------------- markdown report
$os = Get-CimInstance Win32_OperatingSystem
$lines = New-Object System.Collections.Generic.List[string]
$lines.Add('# Orba Desktop — native layer acceptance report')
$lines.Add('')
$lines.Add("| | |")
$lines.Add("|---|---|")
$lines.Add("| Date | $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') |")
$lines.Add("| Machine | $env:COMPUTERNAME |")
$lines.Add("| Windows | $($os.Caption) (build $($os.BuildNumber)) |")
$lines.Add("| User | $env:USERNAME |")
$lines.Add("| Add-on | $($report.addonPath) |")
$lines.Add('')
$lines.Add('| Check | Result | Detail |')
$lines.Add('|---|---|---|')
foreach ($check in $report.checks) {
    $mark = switch ($check.status) {
        'pass' { 'PASS' }
        'fail' { 'FAIL' }
        'skip' { 'SKIP' }
        default { 'NOT RUN' }
    }
    $detail = ($check.detail -replace '\|', '/')
    $lines.Add("| $($check.name) | $mark | $detail |")
}
$lines.Add('')
$lines.Add("Summary: $($report.summary.pass) passed, $($report.summary.fail) failed, $($report.summary.skip) skipped, $($report.summary.notRun) not run.")
$lines.Add('')
$lines.Add('A check marked SKIP or NOT RUN was not performed; it is listed so the gap is visible, not smoothed over.')
$lines.Add('')
$lines.Add('## Sign-off')
$lines.Add('')
$lines.Add('Reviewed by: ______________________    Date: ______________')
$lines.Add('')
$lines.Add('Notes:')
$lines.Add('')
$mdPath = Join-Path $OutDir "acceptance-report-$stamp.md"
$lines | Set-Content -Path $mdPath -Encoding UTF8

Write-Host ''
Write-Host ("Checks: {0} passed, {1} failed, {2} skipped, {3} not run." -f `
    $report.summary.pass, $report.summary.fail, $report.summary.skip, $report.summary.notRun)
Write-Host "Report: $mdPath"
if ($report.summary.fail -gt 0) { exit 1 }
exit 0
