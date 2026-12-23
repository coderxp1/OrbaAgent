# Install-And-Build.ps1 — one-command setup for Orba Desktop with the
# computer-use native layer, on paul's Windows machine.
#
#   powershell -ExecutionPolicy Bypass -File Install-And-Build.ps1
#
# What it does, in order:
#   1. Reports the machine (Windows build, architecture, admin state).
#   2. Installs missing prerequisites with winget: Node.js LTS, Git,
#      Python 3.12, and Visual Studio 2022 Build Tools (C++ workload).
#      Installers that need administrator consent show the operating
#      system's own prompt directly; this script never asks for,
#      stores, or replays a credential, and never requests elevation
#      for the Orba app itself — the app always runs at the signed-in
#      user's normal integrity level (COMPUTER-USE-DESIGN.md §8).
#   3. npm install for the Electron app.
#   4. Builds the orba-native add-on for Node, runs its protocol and
#      policy tests, keeps that binary for the acceptance driver,
#      then rebuilds the add-on against the Electron headers for the
#      packaged app.
#   5. Builds the Windows portable app with electron-builder.
#   6. Prints a version and artifact summary.
#
# Safe to re-run: every step is check-first and idempotent.
[CmdletBinding()]
param(
    [string]$DesktopAppDir = (Join-Path $PSScriptRoot '..\..\..'),
    [switch]$SkipAppBuild
)

$ErrorActionPreference = 'Stop'
$NativeDir = Join-Path $PSScriptRoot '..'
$AppDir = Join-Path $DesktopAppDir 'app'

function Step([string]$text) { Write-Host "`n=== $text ===" -ForegroundColor Cyan }
function Info([string]$text) { Write-Host "  $text" }
function Fail([string]$text) { throw "Install-And-Build: $text" }

function Test-Command([string]$name) { return [bool](Get-Command $name -ErrorAction SilentlyContinue) }

function Refresh-Path {
    $machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $user = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machine;$user"
}

function Install-WithWinget([string]$id, [string]$label, [string]$overrideArgs) {
    Info "Installing $label ($id) ..."
    $wingetArgs = @('install', '--id', $id, '--exact', '--accept-source-agreements', '--accept-package-agreements')
    if ($overrideArgs) { $wingetArgs += @('--override', $overrideArgs) }
    & winget @wingetArgs
    if ($LASTEXITCODE -ne 0) { Fail "winget could not install $label (exit $LASTEXITCODE). Install it manually, then re-run this script." }
    Refresh-Path
}

# ---------------------------------------------------------------- machine
Step 'Machine'
$os = Get-CimInstance Win32_OperatingSystem
Info ("Windows: {0} (build {1}), {2}" -f $os.Caption, $os.BuildNumber, $env:PROCESSOR_ARCHITECTURE)
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Info ("Session: {0} (administrator: {1})" -f $identity.Name, $isAdmin)
if (-not $isAdmin) {
    Info 'Note: this session is not elevated. Tool installers that need administrator'
    Info 'consent will show the operating system prompt themselves; that is expected'
    Info 'and is the only consent this setup ever involves.'
}
if (-not (Test-Command 'winget')) {
    Fail 'winget was not found. Install "App Installer" from the Microsoft Store, then re-run.'
}

# ---------------------------------------------------------------- prerequisites
Step 'Prerequisites'
if (-not (Test-Command 'node')) { Install-WithWinget 'OpenJS.NodeJS.LTS' 'Node.js LTS' $null }
if (-not (Test-Command 'git')) { Install-WithWinget 'Git.Git' 'Git' $null }
if (-not (Test-Command 'python')) { Install-WithWinget 'Python.Python.3.12' 'Python 3.12' $null }

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$hasVcTools = $false
if (Test-Path $vswhere) {
    $found = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    $hasVcTools = [bool]$found
}
if (-not $hasVcTools) {
    Install-WithWinget 'Microsoft.VisualStudio.2022.BuildTools' 'Visual Studio 2022 Build Tools' '--quiet --wait --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended'
} else {
    Info 'Visual Studio C++ build tools already present.'
}

Refresh-Path
foreach ($tool in 'node', 'npm', 'git', 'python') {
    if (-not (Test-Command $tool)) { Fail "$tool is still not on PATH after installation." }
}
Info ("node {0} | npm {1} | git {2} | python {3}" -f `
    (& node --version), (& npm --version), ((& git --version) -replace 'git version ', ''), ((& python --version) -replace 'Python ', ''))

# ---------------------------------------------------------------- app dependencies
Step 'App dependencies (npm install)'
Push-Location $AppDir
try {
    & npm install
    if ($LASTEXITCODE -ne 0) { Fail 'npm install failed in the app directory.' }
    $electronVersion = (& node -p "require('./node_modules/electron/package.json').version")
    Info "Electron $electronVersion"
} finally { Pop-Location }

# ---------------------------------------------------------------- native add-on
Step 'Native add-on: build for Node and test'
Push-Location $NativeDir
try {
    & npm install
    if ($LASTEXITCODE -ne 0) { Fail 'npm install failed in native/windows (node-gyp).' }
    & npm run build
    if ($LASTEXITCODE -ne 0) { Fail 'node-gyp build failed for the Node ABI.' }
    & npm test
    if ($LASTEXITCODE -ne 0) { Fail 'native protocol tests failed.' }
    $nodeBuildDir = Join-Path $NativeDir 'build\node'
    New-Item -ItemType Directory -Force -Path $nodeBuildDir | Out-Null
    Copy-Item (Join-Path $NativeDir 'build\Release\orba_native.node') (Join-Path $nodeBuildDir 'orba_native.node') -Force
    Info 'Node-ABI add-on kept in build\node for the acceptance driver.'

    Step 'Native add-on: rebuild for Electron'
    & npm run build-electron
    if ($LASTEXITCODE -ne 0) { Fail 'node-gyp build failed for the Electron ABI.' }
    Info 'Electron-ABI add-on in build\Release (this is the binary the packaged app loads).'
} finally { Pop-Location }

# ---------------------------------------------------------------- app build
if (-not $SkipAppBuild) {
    Step 'App build (electron-builder, Windows portable)'
    Push-Location $AppDir
    try {
        & npm run build
        if ($LASTEXITCODE -ne 0) { Fail 'electron-builder failed.' }
    } finally { Pop-Location }
}

# ---------------------------------------------------------------- summary
Step 'Summary'
$appPackage = Get-Content (Join-Path $AppDir 'package.json') -Raw | ConvertFrom-Json
Info ("Orba Desktop version: {0}" -f $appPackage.version)
Info ("Electron: {0}" -f $electronVersion)
Info ("Add-on (Electron ABI): {0}" -f (Join-Path $NativeDir 'build\Release\orba_native.node'))
Info ("Add-on (Node ABI):     {0}" -f (Join-Path $NativeDir 'build\node\orba_native.node'))
$dist = Join-Path $AppDir 'dist'
if (Test-Path $dist) {
    Get-ChildItem $dist -Filter '*.exe' | ForEach-Object { Info ("Portable build:        {0}" -f $_.FullName) }
}
Info ''
Info 'Next step: run Invoke-Acceptance.ps1 in this folder to verify the native layer'
Info 'against the live desktop and produce the acceptance report.'
