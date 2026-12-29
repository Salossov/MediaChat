param([string]$ReleasePath, [string]$Image='mediachat-local', [string]$Tag='stable', [switch]$Pull)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$root = Split-Path $PSScriptRoot
$project = 'mediachatcheck' + [guid]::NewGuid().ToString('N').Substring(0,12)
$restoreProject = $project + 'restore'
$env:POSTGRES_PASSWORD = $null
$env:MEDIA_CHAT_SERVER_KEY = $null
$env:MEDIA_CHAT_PUBLISHED_PORT = '0'
$env:MEDIA_CHAT_IMAGE = $Image
$env:MEDIA_CHAT_TAG = $Tag
$env:MEDIA_CHAT_OWNER = '1000:1000'
$testRoot = Join-Path $root "build/$project"
$env:MEDIA_CHAT_BACKUPS = "./build/$project/backups"
$env:COMPOSE_FILE = Join-Path $root 'compose.yaml'
$env:MEDIA_CHAT_URL = 'http://127.0.0.1:3210'
$env:MEDIA_CHAT_NEW_WORLD = 'false'
$env:MEDIA_CHAT_TRUSTED_GAME_SERVERS = '127.0.0.1:25565'
$env:MEDIA_CHAT_UPDATER_PUBLIC_KEY = ''
$env:MEDIA_CHAT_UPDATER_SOURCE = 'local'
$env:MICROSOFT_CLIENT_ID = ''
$env:MICROSOFT_CLIENT_SECRET = ''
$archive = "/backups/$project.tar.gz"
function Invoke-CheckCompose([string]$name, [string[]]$arguments) {
    $env:MEDIA_CHAT_STORAGE = "./build/$project/$name"
    & docker compose --env-file $emptyEnv --project-name $name --profile tools @arguments
    if ($LASTEXITCODE) { throw "Compose failed for $name" }
}
function Test-NetworkService([string]$name, [bool]$register) {
    $app = Invoke-CheckCompose $name @('ps','-q','mediachat')
    $pg = Invoke-CheckCompose $name @('ps','-q','postgres')
    if (!$app -or !$pg -or $pg -eq $app) {throw 'Expected separate application and PostgreSQL containers'}
    foreach ($container in $app,$pg) {
        $mounts = docker inspect --format '{{json .Mounts}}' $container | ConvertFrom-Json
        $target = if ($container -eq $app) {'/var/lib/mediachat'} else {'/var/lib/postgresql'}
        if (@($mounts | Where-Object Type -eq 'volume').Count -or
            !($mounts | Where-Object { $_.Type -eq 'bind' -and $_.Destination -eq $target })) {
            throw "Expected bind mount at $target and no Docker volumes"
        }
    }
    if ((docker inspect --format '{{.Image}}' $app) -ne (docker image inspect --format '{{.Id}}' "${Image}:$Tag")) {
        throw 'Unexpected runtime image'
    }
    $addr = Invoke-CheckCompose $name @('port','mediachat','3210')
    $url = "http://$addr"
    $headers = @{ Host = '127.0.0.1:3210' }
    for ($i=0; $i -lt 30; $i++) {
        try {
            $health = Invoke-RestMethod "$url/api/health" -Headers $headers -TimeoutSec 3
            if ($health.ok) {break}
        } catch { Start-Sleep -Seconds 1 }
    }
    if (!$health.ok) {
        Invoke-CheckCompose $name @('logs','--tail','20','mediachat')
        throw 'Service never became healthy'
    }
    $html = Invoke-WebRequest $url -Headers $headers
    if ($html.Content -notmatch 'MediaChat') {throw 'Missing site'}
    $broker = Invoke-RestMethod "$url/api/broker/config" -Headers $headers
    if ($broker.api -cne $env:MEDIA_CHAT_URL) {throw 'Broker origin differs from the public site'}
    if ($ReleasePath) {
        $manifest = Invoke-RestMethod "$url/api/updater/manifest" -Headers $headers
        $expected = Get-Content -Raw (Join-Path $ReleasePath 'manifest.json') | ConvertFrom-Json
        if ($manifest.signature -cne $expected.signature) {throw 'Unexpected update manifest'}
        $download = Invoke-WebRequest "$url$($manifest.metadata.url)" -Headers $headers
        $digest = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([byte[]]$download.Content)).ToLowerInvariant()
        if ($digest -cne $expected.metadata.sha256) {throw 'Update download mismatch'}
        Write-Output "Signed update $($manifest.metadata.version) download passed"
    }
    $action = if ($register) {'register'} else {'login'}
    $user = Invoke-RestMethod "$url/api/$action" -Method Post -ContentType 'application/json' -Headers $headers -Body $body -SessionVariable cookies
    if (!$user.id) {throw 'No account'}
    if ($register) {
        $headers['X-File-Name']='roundtrip.txt'
        Invoke-RestMethod "$url/api/files" -Method Post -Headers $headers -WebSession $cookies -ContentType 'application/octet-stream' -Body ([Text.Encoding]::UTF8.GetBytes('fixture')) | Out-Null
    }
    $files = Invoke-RestMethod "$url/api/files" -Headers $headers -WebSession $cookies
    $file = $files.files | Where-Object name -eq 'roundtrip.txt' | Select-Object -First 1
    if (!$file.id) {throw 'Missing file after login'}
    $resource = "$url/api/content/$($file.id)"
    $head = Invoke-WebRequest $resource -Method Head -Headers $headers -WebSession $cookies
    if ([long]$head.Headers['Content-Length'][0] -ne 7) {throw "Wrong HEAD length: $($head.Headers['Content-Length'])"}
    $data = Invoke-WebRequest $resource -Headers $headers -WebSession $cookies
    $content = if ($data.Content -is [byte[]]) {[Text.Encoding]::UTF8.GetString($data.Content)} else {$data.Content}
    if ($content -cne 'fixture') {throw 'Incorrect file bytes'}
    if (!$register) {
        $headers['X-File-Name']='after-restore.txt'
        Invoke-RestMethod "$url/api/files" -Method Post -Headers $headers -WebSession $cookies -ContentType 'application/octet-stream' -Body ([Text.Encoding]::UTF8.GetBytes('writable')) | Out-Null
    }
    Write-Output "Site, $action, HEAD, file bytes and write checks passed"
}
Push-Location $root
try {
    $body = @{name='Fixture'; email='fixture@example.test'; password=[guid]::NewGuid().ToString('N')} | ConvertTo-Json
    New-Item -ItemType Directory -Path $testRoot | Out-Null
    if ($IsLinux) {
        $uid = id -u
        $gid = id -g
        if ($uid -ne '0' -and $gid -ne '0') { $env:MEDIA_CHAT_OWNER = "${uid}:$gid" }
    }
    $emptyEnv = Join-Path $testRoot 'check.env'
    New-Item -Path $emptyEnv -ItemType File | Out-Null
    if ($Pull) { Invoke-CheckCompose $project @('pull') }
    Invoke-CheckCompose $project @('up','--no-build','--wait','--wait-timeout','90','mediachat')
    $secrets = "$testRoot/$project/secrets"
    $password = Get-Content -Raw "$secrets/db/password"
    $key = Get-Content -Raw "$secrets/server-key"
    if ($password -cnotmatch '^[0-9a-f]{64}$' -or $key -cnotmatch '^[0-9a-f]{64}$' -or $password -ceq $key) {
        throw 'Missing or invalid generated secrets'
    }
    if ($ReleasePath) {
        Invoke-CheckCompose $project @('cp',"$ReleasePath/.",'mediachat:/tmp/mediachat-release')
        Invoke-CheckCompose $project @('exec','-T','mediachat','bun','run','install-update.ts','/tmp/mediachat-release')
    }
    Test-NetworkService $project $true
    Invoke-CheckCompose $project @('down')
    Invoke-CheckCompose $project @('up','--no-build','--wait','--wait-timeout','90','mediachat')
    if ((Get-Content -Raw "$secrets/db/password") -cne $password -or (Get-Content -Raw "$secrets/server-key") -cne $key) {
        throw 'Recreating containers changed generated credentials'
    }
    Test-NetworkService $project $false
    Write-Output 'Bind mount persistence after recreation passed'
    Invoke-CheckCompose $project @('stop','mediachat')
    Invoke-CheckCompose $project @('run','--rm','backup','backup','--driver','postgres','--data-dir','/data','--output',$archive)
    $env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
    $env:MEDIA_CHAT_SERVER_KEY = $key
    Invoke-CheckCompose $restoreProject @('up','--wait','--wait-timeout','90','postgres')
    $restored = "$testRoot/$restoreProject/secrets"
    if ((Get-Content -Raw "$restored/db/password") -cne $env:POSTGRES_PASSWORD -or (Get-Content -Raw "$restored/server-key") -cne $key) {
        throw 'Existing .env credentials were not retained'
    }
    $env:POSTGRES_PASSWORD = $null
    $env:MEDIA_CHAT_SERVER_KEY = $null
    Invoke-CheckCompose $restoreProject @('run','--rm','backup','restore','--driver','postgres','--data-dir','/data','--archive',$archive)
    Invoke-CheckCompose $restoreProject @('up','--no-build','--wait','--wait-timeout','90','mediachat')
    Test-NetworkService $restoreProject $false
    $env:MEDIA_CHAT_URL = 'https://media.example.test'
    Invoke-CheckCompose $restoreProject @('up','--no-build','--wait','--wait-timeout','90','mediachat')
    $url = 'http://' + (Invoke-CheckCompose $restoreProject @('port','mediachat','3210'))
    $public = @{Host=([uri]$env:MEDIA_CHAT_URL).Host; Origin=$env:MEDIA_CHAT_URL; 'X-Forwarded-Proto'='https'}
    $site = Invoke-WebRequest "$url/" -Headers $public
    $broker = Invoke-RestMethod "$url/api/broker/config" -Headers $public
    if ($site.Content -notmatch 'MediaChat' -or $broker.api -cne $env:MEDIA_CHAT_URL) {throw 'Public site and API must share the same origin'}
    foreach ($kind in 'desktop','game') {
        $device = Invoke-RestMethod "$url/api/device/start" -Headers $public -Method Post -ContentType 'application/json' -Body (@{kind=$kind} | ConvertTo-Json)
        if (!$device.code -or $device.verificationUrl -cne "$env:MEDIA_CHAT_URL/?device=$($device.code)") {throw "Unexpected $kind verification URL"}
    }
    $public.Origin = 'https://other.example.test'
    $denied = Invoke-WebRequest "$url/api/device/start" -Headers $public -Method Post -ContentType 'application/json' -Body '{"kind":"desktop"}' -SkipHttpErrorCheck
    if ($denied.StatusCode -ne 403) {throw 'Cross-origin POST accepted'}
    Write-Output 'Shared HTTPS origin for site, broker, desktop and game passed'
} finally {
    foreach ($name in $project,$restoreProject) {
        Invoke-CheckCompose $name @('down')
    }
    $absolute = (Resolve-Path -LiteralPath $testRoot).Path
    if ($absolute -ne (Join-Path $root "build/$project") -or $project -notmatch '^mediachatcheck[a-f0-9]{12}$') {
        throw 'Unexpected test directory'
    }
    if ($IsLinux -and (id -u) -ne '0') {
        docker run --rm --tmpfs /var/lib/postgresql --mount "type=bind,source=$absolute,target=/check" --entrypoint chown postgres:19-alpine -R "$($uid):$gid" /check
    }
    Remove-Item -LiteralPath $absolute -Recurse -Force
    Pop-Location
}
