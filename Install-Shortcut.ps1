# Creates (or re-points) the "QC Price Search" desktop icon at this folder. Re-run it if you move the folder.
$desktop = [Environment]::GetFolderPath('Desktop')
$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$desktop\QC Price Search.lnk")
$lnk.TargetPath = "$env:WINDIR\System32\WindowsPowerShell\v1.0\powershell.exe"
$lnk.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File `"$PSScriptRoot\QC-Search.ps1`""
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.IconLocation = "C:\Program Files\Google\Chrome\Application\chrome.exe,0"
$lnk.Description = 'Compare a product across Blinkit, Zepto, Instamart, Flipkart Minutes, Amazon Now, JioMart, BigBasket'
$lnk.Save()
"Shortcut created: $desktop\QC Price Search.lnk"
