#requires -Version 7.4
param([string]$Tag, [switch]$Local, [string]$Notes = '', [switch]$ManifestOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$exe = Join-Path $root 'build/MediaChat.exe'
$file = Get-Item -LiteralPath $exe
if ($file.Length -gt 256MB) { throw 'Desktop EXE exceeds the signed updater limit.' }
$bytes = [IO.File]::ReadAllBytes($exe)
$version = $file.VersionInfo.FileVersion
if ($version -cne (Get-Content -Raw "$root/desktop/version.txt").Trim() -or $Tag -cne "v$version") {
    throw 'Tag, version.txt and EXE version must match exactly.'
}
$sources = 'Api','Profiles','Broker','OperationProgress','SelfUpdate' | ForEach-Object { "$root/desktop/$_.cs" }
Add-Type -Path ($sources + "$PSScriptRoot/ReleaseBundle.cs") -CompilerOptions '/define:NET'
$pin = [IO.File]::ReadAllBytes("$root/desktop/updater-public.json")
$publicKey = [MediaChat.ReleaseBundle]::Inspect($bytes, [version]$version, $pin)
$meta = [MediaChat.SelfUpdateMetadata]::new()
$meta.channel = 'stable'
$meta.version = $version
$meta.minVersion = ''
$meta.fileName = 'MediaChat.exe'
$meta.size = $bytes.Length
$meta.sha256 = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
$meta.url = '/api/updater/files/' + $meta.sha256
$now = [DateTime]::UtcNow
$meta.publishedAt = $now.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
$meta.expiresAt = $now.AddDays(90).ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
$meta.notes = $Notes
$payload = [MediaChat.ReleaseBundle]::Payload($meta, $publicKey.id)
$key = [Security.Cryptography.ECDsa]::Create()
try {
    if ($Local) {
        $file = Join-Path $env:LOCALAPPDATA 'MediaChat/Signing/updater-p256.dpapi'
        $raw = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($file), $null, 'CurrentUser')
    } else {
        if (!$env:MEDIA_CHAT_SIGNING_KEY) { throw 'Missing MEDIA_CHAT_SIGNING_KEY secret.' }
        try { $raw = [Convert]::FromBase64String($env:MEDIA_CHAT_SIGNING_KEY) }
        catch { throw 'Invalid signing secret encoding.' }
        $env:MEDIA_CHAT_SIGNING_KEY = $null
    }
    $read = 0
    $key.ImportPkcs8PrivateKey($raw, [ref]$read)
    if ($read -ne $raw.Length) { throw 'Invalid private key size.' }
    $sig = $key.SignData($payload, [Security.Cryptography.HashAlgorithmName]::SHA256,
        [Security.Cryptography.DSASignatureFormat]::IeeeP1363FixedFieldConcatenation)
} finally {
    if ($raw) { [Array]::Clear($raw, 0, $raw.Length) }
    $key.Dispose()
}
$envelope = [ordered]@{
    format = 'mediachat-desktop-update-v1'
    keyId = $publicKey.id
    algorithm = 'ECDSA-P256-SHA256'
    signature = [Convert]::ToBase64String($sig).TrimEnd('=').Replace('+','-').Replace('/','_')
    metadata = $meta
}
$json = [Text.Encoding]::UTF8.GetBytes(($envelope | ConvertTo-Json -Depth 4 -Compress))
[MediaChat.ReleaseBundle]::Verify($json, $publicKey)
$dest = Join-Path $root "build/releases/$Tag"
[IO.Directory]::CreateDirectory($dest) | Out-Null
if (!$ManifestOnly) {
    [IO.Directory]::CreateDirectory("$dest/files") | Out-Null
    [IO.File]::WriteAllBytes("$dest/files/$($meta.sha256).exe", $bytes)
}
[IO.File]::WriteAllBytes("$dest/manifest.json", $json)
Write-Output "Verified signed update $Tag ($($meta.sha256))"
