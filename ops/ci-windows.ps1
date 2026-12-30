#requires -Version 7.4
param([switch]$Offline)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
if (!$IsWindows) { throw 'Windows x64 is required for the tray application.' }
Set-Location (Split-Path $PSScriptRoot)
$env:MEDIA_CHAT_TEST_DATABASE_URL = $null
$env:MEDIA_CHAT_DB_DRIVER = 'sqlite'
$env:MEDIA_CHAT_DATABASE_URL = $null
if (!$Offline) {
    npm ci --prefix web
    bun install --cwd backend --frozen-lockfile
}
npm run build --prefix web
Push-Location backend
try {
    bun run check
    bun test --timeout 30000
} finally { Pop-Location }
python ops/test_backup.py
$options = @('--no-daemon', 'build')
if ($Offline) { $options += '--offline' }
& ./gradlew.bat @options
pwsh -NoProfile -File desktop/build.ps1 -Test
pwsh -NoProfile -File desktop/test-self-update.ps1 -Bundle build/MediaChat.exe
python ops/package_windows.py
$image = ($env:MEDIA_CHAT_IMAGE ?? 'ghcr.io/salossov/mediachat').ToLowerInvariant()
if ($image -notmatch '^[a-z0-9.-]+(:[0-9]+)?/[a-z0-9._-]+/[a-z0-9._-]+$') { throw 'Invalid release image' }
(Get-Content -Raw compose.yaml).Replace('ghcr.io/salossov/mediachat', $image) |
    Set-Content -Encoding utf8NoBOM -NoNewline build/compose.yaml
