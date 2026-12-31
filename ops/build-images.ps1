#requires -Version 7.4
param([string]$Image = 'mediachat-local', [string]$Tag = 'stable', [switch]$UseBuiltWeb)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Split-Path $PSScriptRoot)
$revision = git rev-parse HEAD
$labels = @('--label', "org.opencontainers.image.revision=$revision", '--label', "org.opencontainers.image.version=$((Get-Content -Raw desktop/version.txt).Trim())")
if ($env:GITHUB_SERVER_URL -and $env:GITHUB_REPOSITORY) {
    $labels += @('--label', "org.opencontainers.image.source=$env:GITHUB_SERVER_URL/$env:GITHUB_REPOSITORY")
}
foreach ($target in 'runtime','backup') {
    $prefix = if ($target -eq 'runtime') { '' } else { 'backup-' }
    $buildArgs = if ($target -eq 'runtime' -and $UseBuiltWeb) {
        @('--build-arg', 'WEB_STAGE=web-prebuilt')
    } else { @() }
    docker build --target $target @labels @buildArgs --tag "${Image}:$prefix$Tag" .
}
