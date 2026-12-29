#requires -Version 7.4
param([string]$Image = 'mediachat-local', [string]$Tag = 'stable')
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Split-Path $PSScriptRoot)
$revision = git rev-parse HEAD
foreach ($target in 'runtime','backup') {
    $prefix = if ($target -eq 'runtime') { '' } else { 'backup-' }
    docker build --target $target --label "org.opencontainers.image.revision=$revision" --tag "${Image}:$prefix$Tag" .
}
