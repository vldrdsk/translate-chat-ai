# Points the mod's auto-update at your GitHub fork and rebuilds manifest.json.
#
#   powershell -ExecutionPolicy Bypass -File tools\fork-setup.ps1 -User <github-name>
#
# Run it from the repository root. Re-run only -Manifest after any later change:
#   powershell -ExecutionPolicy Bypass -File tools\fork-setup.ps1 -Manifest
#
# The toolbox downloads module.json and manifest.json from `servers` and fetches every file whose
# SHA-256 differs from the manifest. Hashes are taken over LF line endings, as files are stored in git.

param(
    [string]$User,
    [string]$Repo = 'translate-chat-ai',
    [string]$Branch = 'main',
    [switch]$Manifest
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
$utf8 = New-Object System.Text.UTF8Encoding($false)

if (-not $Manifest) {
    if (-not $User) { throw 'Pass your GitHub name: -User <github-name>' }
    $base = "https://github.com/$User/$Repo"

    $module = [IO.File]::ReadAllText("$root\module.json", $utf8)
    $module = $module -replace '"servers":\s*\[[^\]]*\]', ('"servers": ["https://raw.githubusercontent.com/' + $User + '/' + $Repo + '/' + $Branch + '/"]')
    $module = $module -replace '"disableAutoUpdate":\s*(true|false)', '"disableAutoUpdate": false'
    $module = $module -replace '"supportUrl":\s*"[^"]*"', ('"supportUrl": "' + $base + '/issues"')
    [IO.File]::WriteAllText("$root\module.json", $module, $utf8)

    $package = [IO.File]::ReadAllText("$root\package.json", $utf8)
    $package = $package -replace 'github\.com/[^/"]+/translate-chat-ai', "github.com/$User/$Repo"
    [IO.File]::WriteAllText("$root\package.json", $package, $utf8)
    Write-Host "module.json: updates from $base ($Branch), auto-update on"
}

# Files the mod needs at runtime: everything in git (tracked or new), except the excluded ones.
$excluded = '^(manifest\.json|LICENSE|\.gitattributes|\.gitignore|img/.*|tools/.*)$'
$binary = '\.(jpg|jpeg|png|gif|ico|zip)$'
$files = @(git ls-files --cached --others --exclude-standard) | Where-Object { $_ -and $_ -notmatch $excluded } | Sort-Object -Unique
if (-not $files.Count) { throw 'No files found: run this from a git clone of the repository.' }

$sha = [Security.Cryptography.SHA256]::Create()
$entries = foreach ($file in $files) {
    $bytes = [IO.File]::ReadAllBytes((Join-Path $root $file))
    if ($file -notmatch $binary) {
        $text = $utf8.GetString($bytes).Replace("`r`n", "`n")
        $bytes = $utf8.GetBytes($text)
    }
    $hash = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') })
    '        "' + $file + '": "' + $hash + '"'
}
$json = "{`n    `"files`": {`n" + ($entries -join ",`n") + "`n    }`n}"
[IO.File]::WriteAllText("$root\manifest.json", $json, $utf8)
Write-Host "manifest.json: $($files.Count) files"
