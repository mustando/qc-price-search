# One-click launcher: asks for a product, searches all apps, opens the comparison page.
param([string]$Query)
Add-Type -AssemblyName System.Windows.Forms, Microsoft.VisualBasic
Set-Location $PSScriptRoot

function Show-Message($text, $icon = 'Information') {
    [System.Windows.Forms.MessageBox]::Show($text, 'Quick Commerce Search', 'OK', $icon) | Out-Null
}

# Installed from GitHub (install.ps1 leaves the .installed file)? Then fetch a newer version first. No internet = carry on.
if (Test-Path "$PSScriptRoot\.installed") {
    powershell -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot\install.ps1" -Update
}

# First run: your area and address, once. Kept in settings.json on this PC.
if (-not (Test-Path "$PSScriptRoot\settings.json")) {
    $area = [Microsoft.VisualBasic.Interaction]::InputBox("Your area, state and pincode.`n`nExample: Andheri West, Maharashtra 400053", 'Quick Commerce Search: first-time setup')
    if (-not $area) { exit }
    $address = [Microsoft.VisualBasic.Interaction]::InputBox("The start of your delivery address, as it is saved in the apps (flat and building).`n`nExample: B 12 Example Towers`n`nUsed to pick your address when an app asks.", 'Quick Commerce Search: first-time setup')
    $json = @{ location = $area.Trim(); address = $address.Trim() } | ConvertTo-Json
    [IO.File]::WriteAllText("$PSScriptRoot\settings.json", $json) # UTF-8 without the mark that Node can't read
}

# First run: log in and set the delivery location in every app, once.
if (-not (Test-Path "$PSScriptRoot\chrome-profile\.setup-done")) {
    $place = (Get-Content "$PSScriptRoot\settings.json" -Raw -Encoding UTF8 | ConvertFrom-Json).location
    Show-Message ("First-time setup.`n`nChrome will open all 7 apps. In each tab, log in if asked and set your delivery " +
        "location to $place.`n`nClose that Chrome window when you're done; the search starts after that.")
    node qc-search.mjs --setup
}

# No query given: open the search page in Chrome (suggestions as you type; commas for several items).
if (-not $Query) {
    node qc-search.mjs --ui
    if ($LASTEXITCODE -ne 0) { Show-Message "The search failed. Run it from a terminal to see the error:`n`nnode qc-search.mjs --ui" 'Error' }
    exit
}

node qc-search.mjs $Query
if ($LASTEXITCODE -ne 0) { Show-Message "The search failed. Run it from a terminal to see the error:`n`nnode qc-search.mjs `"$Query`"" 'Error' }
