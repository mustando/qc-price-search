# Lets you use the tool from your phone, wherever you are, through Tailscale. Run it once: right-click > Run with PowerShell.
# Run it again to change the PIN (that signs out every phone).
# Before this: install Tailscale on this PC and on your phone, and sign in to both with the same account.
Add-Type -AssemblyName System.Windows.Forms, Microsoft.VisualBasic
Set-Location $PSScriptRoot
function Show-Message($text, $icon = 'Information') {
    [System.Windows.Forms.MessageBox]::Show($text, 'Quick Commerce Search on your phone', 'OK', $icon) | Out-Null
}

$ts = "$env:ProgramFiles\Tailscale\tailscale.exe"
if (-not (Test-Path $ts)) {
    Show-Message "Tailscale isn't installed on this PC yet.`n`nInstall it from tailscale.com/download, sign in, then run this again." 'Warning'
    exit
}

# 1. Your PIN, asked for on the phone.
$pin = [Microsoft.VisualBasic.Interaction]::InputBox("Choose a PIN of 4 to 8 digits. Your phone asks for it the first time.", 'Quick Commerce Search on your phone')
if (-not $pin) { exit }
$out = $pin | node qc-search.mjs --phone-pin
if ($LASTEXITCODE -ne 0) { Show-Message "$out" 'Warning'; exit }

# 2. The helper: starts now, and at every sign-in.
$startup = [Environment]::GetFolderPath('Startup')
$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$startup\QC Price Search phone helper.lnk")
$lnk.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSScriptRoot\QC-Phone.ps1`""
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.Save()
$running = Get-CimInstance Win32_Process -Filter "name='node.exe'" | Where-Object { $_.CommandLine -match 'qc-search\.mjs"? --phone$' }
if (-not $running) { Start-Process powershell -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSScriptRoot\QC-Phone.ps1`"" -WindowStyle Hidden }

# 3. Tailscale passes the helper on to your own devices only, over HTTPS. The first time, it may ask you to allow HTTPS
#    for your Tailscale network: open the link it shows, allow it, and run this again.
$serve = & $ts serve --bg 9337 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) { Show-Message "Tailscale couldn't share the page yet:`n`n$serve" 'Warning'; exit }
$name = ((& $ts status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
Set-Clipboard "https://$name"
Show-Message ("Done. On your phone, with Tailscale on, open:`n`nhttps://$name`n`n(copied to the clipboard). Enter your PIN, then " +
    "add it to your home screen from Chrome's menu.`n`nThis PC must stay on and signed in; it may be locked.")
