#requires -Version 7.4
param(
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$Tag,
    [switch]$LocalRegistry
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Split-Path $PSScriptRoot)
$Repository = $Repository.ToLowerInvariant()
if ($Repository -notmatch '^[a-z0-9][a-z0-9.-]*(?::[0-9]+)?/[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*$') {
    throw 'Expected registry/owner/repository'
}
$hostName = $Repository.Split('/')[0]
if ($LocalRegistry -and $hostName -notmatch '^127\.0\.0\.1:[0-9]+$') { throw 'Local tests require a loopback registry' }
$version = (Get-Content -Raw desktop/version.txt).Trim()
if ($Tag -cne "v$version" -or $Tag -cnotmatch '^v\d+\.\d+\.\d+\.\d+$') { throw 'Unexpected release tag' }
$tested = Get-Content -Raw build/tested-images.json | ConvertFrom-Json
if ($tested.revision -cne (git rev-parse HEAD) -or $tested.tag -cnotmatch '^ci-[a-f0-9]{32}$') { throw 'Stale image receipt' }
$images = [ordered]@{'backup-' = $tested.backup; '' = $tested.runtime}
foreach ($prefix in $images.Keys) {
    $ref = "mediachat-local:$prefix$($tested.tag)"
    $actual = docker image inspect --format '{{.Id}}' $ref
    $revision = docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' $ref
    if ($actual -cne $images[$prefix] -or $revision -cne $tested.revision) { throw "Image mismatch for $ref" }
}
$config = Join-Path ([IO.Path]::GetTempPath()) ('mc-docker-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $config | Out-Null
try {
    if (!$LocalRegistry) {
        if (!$env:REGISTRY_USER -or !$env:REGISTRY_TOKEN) {throw 'Registry credentials missing'}
        $env:REGISTRY_TOKEN | docker --config $config login $hostName --username $env:REGISTRY_USER --password-stdin
        $env:REGISTRY_TOKEN = $null
    }
    foreach ($alias in $Tag,'stable') {
        foreach ($prefix in $images.Keys) {
            $dest = "${Repository}:$prefix$alias"
            docker image tag "mediachat-local:$prefix$($tested.tag)" $dest
            if ((docker image inspect --format '{{.Id}}' $dest) -cne $images[$prefix]) { throw "Tag mismatch for $dest" }
            docker --config $config push $dest
        }
    }
} finally {
    $env:REGISTRY_TOKEN = $null
    if (!$LocalRegistry) { docker --config $config logout $hostName | Out-Null }
    $path = (Resolve-Path -LiteralPath $config).Path
    if ([IO.Path]::GetFullPath($config) -eq $path -and (Split-Path $path -Leaf) -match '^mc-docker-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $path -Recurse -Force
    }
}
