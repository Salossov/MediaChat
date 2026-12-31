#requires -Version 7.4
param(
    [string]$ReleasePath, [switch]$DatabaseOnly, [switch]$ContainerOnly, [switch]$UseBuiltWeb,
    [string]$RegistryCache, [switch]$WriteRegistryCache
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
Set-Location (Split-Path $PSScriptRoot)
if ((docker info --format '{{.OSType}}') -ne 'linux') { throw 'Switch Docker to Linux containers.' }
if ($DatabaseOnly -and $ContainerOnly) { throw 'Choose one CI phase.' }
if (!$ContainerOnly) {
    $env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
    $name = 'mediachat-ci-' + [guid]::NewGuid().ToString('N')
    $id = docker run --rm -d --tmpfs /var/lib/postgresql --name $name -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_DB=mc_test postgres:19-alpine
    try {
        $ready = $false
        for ($i=0; $i -lt 50; $i++) {
            try {
                docker exec $id pg_isready -h 127.0.0.1 -U postgres -d mc_test | Out-Null
                $ready = $true
                break
            } catch { Start-Sleep -Seconds 1 }
        }
        if (!$ready) { throw 'PostgreSQL startup timed out.' }
        $addr = docker port $id 5432/tcp
        $env:MEDIA_CHAT_TEST_DATABASE_URL = "postgresql://postgres:$($env:POSTGRES_PASSWORD)@$addr/mc_test"
        Push-Location backend
        try {
            bun test --timeout 30000 ./postgres.test.ts ./postgres.integration.test.ts
            bun test --timeout 30000 ./pg-network.integration.test.ts
        } finally { Pop-Location }
    } finally {
        $env:MEDIA_CHAT_TEST_DATABASE_URL = $null
        docker stop $id | Out-Null
    }
}
if ($DatabaseOnly) { return }
$revision = git rev-parse HEAD
$tag = 'ci-' + [guid]::NewGuid().ToString('N')
$image = 'mediachat-local'
& ./ops/build-images.ps1 -Image $image -Tag $tag -UseBuiltWeb:$UseBuiltWeb `
    -RegistryCache $RegistryCache -WriteRegistryCache:$WriteRegistryCache
$tests = (Resolve-Path backend).Path
docker run --rm --network none --mount "type=bind,source=$tests/avif-frames.test.ts,target=/app/backend/avif-frames.test.ts,readonly" --mount "type=bind,source=$tests/fixtures,target=/app/backend/fixtures,readonly" "${image}:$tag" sh -ec 'ffmpeg -version >/dev/null; ffprobe -version >/dev/null; bun test ./avif-frames.test.ts'
$runtime = docker image inspect --format '{{.Id}}' "${image}:$tag"
$backup = docker image inspect --format '{{.Id}}' "${image}:backup-$tag"
& ./ops/verify-compose.ps1 -ReleasePath $ReleasePath -Image $image -Tag $tag
@{revision=$revision; tag=$tag; runtime=$runtime; backup=$backup} |
    ConvertTo-Json | Set-Content -Encoding utf8NoBOM build/tested-images.json
