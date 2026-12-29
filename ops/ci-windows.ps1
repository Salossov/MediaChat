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
pwsh -NoProfile -File desktop/test-self-update.ps1
python ops/package_windows.py
python ops/package_docker.py
