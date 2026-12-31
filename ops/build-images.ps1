#requires -Version 7.4
param(
    [string]$Image = 'mediachat-local', [string]$Tag = 'stable', [switch]$UseBuiltWeb,
    [string]$RegistryCache, [switch]$WriteRegistryCache
)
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
    $dockerArgs = @('--target', $target) + $labels + @('--tag', "${Image}:$prefix$Tag")
    if ($target -eq 'runtime' -and $UseBuiltWeb) { $dockerArgs += @('--build-arg', 'WEB_STAGE=web-prebuilt') }
    if ($RegistryCache) {
        if ($target -eq 'runtime') { $dockerArgs += @('--cache-from', "type=registry,ref=$RegistryCache") }
        docker buildx build --load @dockerArgs .
    } else {
        docker build @dockerArgs .
    }
}
if ($RegistryCache -and $WriteRegistryCache) {
    docker buildx build --target avif-build --output type=cacheonly `
        --cache-from "type=registry,ref=$RegistryCache" `
        --cache-to "type=registry,ref=$RegistryCache,mode=max,ignore-error=true" .
}
