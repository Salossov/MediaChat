param([string]$ReleasePath)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$project = 'mediachatcheck' + [guid]::NewGuid().ToString('N').Substring(0,12)
$restoreProject = $project + 'restore'
$env:POSTGRES_PASSWORD = [guid]::NewGuid().ToString('N')
$env:MEDIA_CHAT_SERVER_KEY = [guid]::NewGuid().ToString('N')
$env:MEDIA_CHAT_PUBLISHED_PORT = '0'
$env:MEDIA_CHAT_POSTGRES_PORT = '0'
$env:MEDIA_CHAT_URL = 'http://127.0.0.1:3210'
$env:MEDIA_CHAT_NEW_WORLD = 'false'
$env:MEDIA_CHAT_TRUSTED_GAME_SERVERS = '127.0.0.1:25565'
$env:MEDIA_CHAT_UPDATER_PUBLIC_KEY = ''
$env:MICROSOFT_CLIENT_ID = ''
$env:MICROSOFT_CLIENT_SECRET = ''
$archive = "/backups/$project.tar.gz"
function Invoke-CheckCompose([string]$name, [string[]]$arguments) {
    & docker compose --env-file $emptyEnv --project-name $name --profile tools @arguments
    if ($LASTEXITCODE) { throw "Compose failed for $name" }
}
function Test-NetworkService([string]$name, [bool]$register) {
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
    $emptyEnv = Join-Path $root "build/$project.env"
    New-Item -Path $emptyEnv -ItemType File | Out-Null
    Invoke-CheckCompose $project @('up','--build','--wait','--wait-timeout','90','mediachat')
    if ($ReleasePath) {
        Invoke-CheckCompose $project @('cp',"$ReleasePath/.",'mediachat:/tmp/mediachat-release')
        Invoke-CheckCompose $project @('exec','-T','mediachat','bun','run','install-update.ts','/tmp/mediachat-release')
    }
    Test-NetworkService $project $true
    Invoke-CheckCompose $project @('stop','mediachat')
    Invoke-CheckCompose $project @('run','--build','--rm','backup','backup','--driver','postgres','--data-dir','/data','--output',$archive)
    Invoke-CheckCompose $restoreProject @('up','--wait','--wait-timeout','90','postgres')
    Invoke-CheckCompose $restoreProject @('run','--build','--rm','backup','restore','--driver','postgres','--data-dir','/data','--archive',$archive)
    Invoke-CheckCompose $restoreProject @('up','--build','--wait','--wait-timeout','90','mediachat')
    Test-NetworkService $restoreProject $false
} finally {
    foreach ($name in $project,$restoreProject) {
        & docker compose --env-file $emptyEnv --project-name $name --profile tools down --volumes --rmi local
    }
    Remove-Item -LiteralPath $emptyEnv -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $root "backups/$project.tar.gz") -ErrorAction SilentlyContinue
    Pop-Location
}
