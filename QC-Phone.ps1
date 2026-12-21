# The phone helper: lets your phone use the tool through Tailscale. Started at sign-in by the shortcut that Phone-Setup.ps1
# puts in your Startup folder. It runs hidden and restarts itself if it stops.
Set-Location $PSScriptRoot
while ($true) {
    # Installed from GitHub? Then fetch a newer version first, as the desktop icon does. No internet = carry on.
    if (Test-Path "$PSScriptRoot\.installed") {
        powershell -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\install.ps1" -Update
    }
    node qc-search.mjs --phone *>> "$PSScriptRoot\phone.log"
    if ($LASTEXITCODE -eq 2 -or $LASTEXITCODE -eq 3) { exit } # no PIN set yet, or already running
    Start-Sleep 10
}
