# Installs QC Price Search, or updates it. Run it in PowerShell with:
#   irm https://raw.githubusercontent.com/mustando/qc-price-search/main/install.ps1 | iex
# The desktop icon runs it again with -Update at each start. Your settings, cards, sign-ins and past searches stay: they
# are not part of the download.
param([switch]$Update)

$Repo = 'mustando/qc-price-search'
$Dir = if ($PSScriptRoot) { $PSScriptRoot } else { "$env:USERPROFILE\QC-Price-Search" }

function Install-QC {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue' # the progress bar makes downloads many times slower
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $mark = "$Dir\.installed"
    $have = if (Test-Path $mark) { (Get-Content $mark -Raw).Trim() } else { '' }
    $latest = (Invoke-RestMethod "https://api.github.com/repos/$Repo/commits/main" -TimeoutSec 8).sha
    if ($Update -and $latest -eq $have) { return }

    if (-not $Update) {
        $chrome = $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA | Where-Object { $_ -and (Test-Path "$_\Google\Chrome\Application\chrome.exe") }
        if (-not $chrome) { throw 'Google Chrome is not installed. Install it from google.com/chrome, then run this again.' }
        $node = Get-Command node -ErrorAction SilentlyContinue
        if (-not $node -or [version]((node --version).TrimStart('v')) -lt [version]'20.11') {
            'Installing Node.js...'
            winget install --id OpenJS.NodeJS.LTS --source winget --accept-package-agreements --accept-source-agreements
            $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
            if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Node.js could not be installed. Install the LTS version from nodejs.org, then run this again.' }
        }
    }

    if ($Update) { 'Updating QC Price Search...' } else { 'Downloading QC Price Search...' }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ('qc-' + [guid]::NewGuid())
    New-Item -ItemType Directory $tmp | Out-Null
    try {
        Invoke-WebRequest "https://github.com/$Repo/archive/$latest.zip" -OutFile "$tmp\qc.zip" -UseBasicParsing
        Expand-Archive "$tmp\qc.zip" "$tmp\new"
        $new = (Get-ChildItem "$tmp\new" -Directory)[0].FullName
        $state = { param($root, $what) Get-ChildItem "$root\$what" -File -ErrorAction SilentlyContinue | ForEach-Object { $_.Name + (Get-FileHash $_.FullName).Hash } | Out-String }
        $library = (& $state $Dir 'package-lock.json') -ne (& $state $new 'package-lock.json')
        $extension = (& $state $Dir 'chrome-extension') -ne (& $state $new 'chrome-extension')
        New-Item -ItemType Directory -Force $Dir | Out-Null
        # The tool's own files are listed, so that the next update can delete the ones GitHub no longer has. Your settings,
        # cards and sign-ins are never on that list, so they stay.
        $files = Get-ChildItem $new -Recurse -File | ForEach-Object { $_.FullName.Substring($new.Length + 1) }
        $list = "$Dir\.installed-files"
        if (Test-Path $list) { Get-Content $list | Where-Object { $_ -and $files -notcontains $_ } | ForEach-Object { Remove-Item -LiteralPath (Join-Path $Dir $_) -Force -ErrorAction SilentlyContinue } }
        Copy-Item "$new\*" $Dir -Recurse -Force
        Set-Content $list $files -Encoding utf8
    } finally { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }

    if ($library -or -not (Test-Path "$Dir\node_modules\playwright")) {
        Push-Location $Dir
        try { npm.cmd install --no-audit --no-fund --loglevel=error; if ($LASTEXITCODE) { throw 'Its library could not be installed. Check the internet connection and run this again.' } } finally { Pop-Location }
    }
    # last, so an install that stopped halfway is done again
    Set-Content $mark $latest -Encoding ascii

    if ($Update) {
        if ($extension) {
            Add-Type -AssemblyName System.Windows.Forms
            [System.Windows.Forms.MessageBox]::Show("The Instamart extension has changed too.`n`nIn Chrome, open chrome://extensions and press Reload on `"QC Price Search`".", 'QC Price Search was updated') | Out-Null
        }
        return
    }

    powershell -NoProfile -ExecutionPolicy Bypass -File "$Dir\Install-Shortcut.ps1"
    Set-Clipboard 'chrome://extensions'
    explorer.exe "/select,$Dir\chrome-extension"
    ''
    'Installed. One step left, for Instamart (Chrome only lets you do this yourself):'
    '  1. In your normal Chrome, paste this in the address bar (it is copied already): chrome://extensions'
    '  2. Turn on "Developer mode" (top right).'
    "  3. Press `"Load unpacked`" and choose this folder: $Dir\chrome-extension"
    '  4. In that same Chrome, sign in to Instamart on swiggy.com and set your address.'
    'Then double-click "QC Price Search" on the desktop.'
}

# An update that fails (no internet, GitHub down) must not stop the tool from starting.
if ($Update) { try { Install-QC } catch { "Could not update: $($_.Exception.Message) Starting the version you have." } } else { Install-QC }
