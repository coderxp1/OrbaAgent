# Orba Acceptance Fixture — a window with two text fields:
#
#   acceptance-notes     a plain text box (typing target)
#   acceptance-password  a password box (credential-field target)
#
# The acceptance driver (acceptance-driver.cjs) drives this window
# through the orba-native layer: it checks that the password box is
# determined to be a credential field (the determination the bridge
# relies on to refuse typing into it) and that text typed into the
# plain box actually arrives.
#
# On activation the form focuses the password box, so a focus query
# right after the window is brought to the foreground reports the
# credential field. Run with Windows PowerShell or PowerShell 7:
#
#   powershell -STA -File PasswordFieldFixture.ps1
#
# Close the window to end the fixture.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Orba Acceptance Fixture'
$form.Size = New-Object System.Drawing.Size(440, 240)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $false

$notesLabel = New-Object System.Windows.Forms.Label
$notesLabel.Text = 'Notes (plain field)'
$notesLabel.Location = New-Object System.Drawing.Point(20, 15)
$notesLabel.AutoSize = $true
$form.Controls.Add($notesLabel)

$notes = New-Object System.Windows.Forms.TextBox
$notes.AccessibleName = 'acceptance-notes'
$notes.Location = New-Object System.Drawing.Point(20, 40)
$notes.Size = New-Object System.Drawing.Size(380, 23)
$form.Controls.Add($notes)

$passwordLabel = New-Object System.Windows.Forms.Label
$passwordLabel.Text = 'Password (credential field)'
$passwordLabel.Location = New-Object System.Drawing.Point(20, 80)
$passwordLabel.AutoSize = $true
$form.Controls.Add($passwordLabel)

$password = New-Object System.Windows.Forms.TextBox
$password.AccessibleName = 'acceptance-password'
$password.UseSystemPasswordChar = $true
$password.Location = New-Object System.Drawing.Point(20, 105)
$password.Size = New-Object System.Drawing.Size(380, 23)
$form.Controls.Add($password)

$script:activatedOnce = $false
$form.Add_Activated({
    if (-not $script:activatedOnce) {
        $script:activatedOnce = $true
        $password.Focus() | Out-Null
    }
})

[void]$form.ShowDialog()
