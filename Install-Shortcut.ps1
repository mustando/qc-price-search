# Creates (or re-points) the "QC Price Search" desktop icon at this folder. Re-run it if you move the folder.
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\QC Price Search.lnk")
$lnk.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File `"$PSScriptRoot\QC-Search.ps1`""
$lnk.WorkingDirectory = $PSScriptRoot
# Chrome's picture, wherever Chrome is installed
$chrome = $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA | Where-Object { $_ } | ForEach-Object { "$_\Google\Chrome\Application\chrome.exe" } | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($chrome) { $lnk.IconLocation = "$chrome,0" }
$lnk.Description = 'Compare a product across Blinkit, Zepto, Instamart, Flipkart Minutes, Amazon Now, JioMart, BigBasket'
$lnk.Save()
"Shortcut created: $desktop\QC Price Search.lnk"
