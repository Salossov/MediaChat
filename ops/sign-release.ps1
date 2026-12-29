#requires -Version 7.4
param([string]$Tag, [switch]$Local, [string]$Notes = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot
$exe = Join-Path $root 'build/MediaChat.exe'
$bytes = [IO.File]::ReadAllBytes($exe)
$assembly = [Reflection.Assembly]::Load($bytes)
$version = $assembly.GetName().Version.ToString()
if ($version -cne (Get-Content -Raw "$root/desktop/version.txt").Trim() -or $Tag -cne "v$version") {
    throw 'Tag, version.txt and EXE version must match exactly.'
}
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$keys = $assembly.GetType('MediaChat.SelfUpdateTrust', $true).GetField('PinnedKeys', $flags).GetValue($null)
$pin = Get-Content -Raw "$root/desktop/updater-public.json" | ConvertFrom-Json
if ($keys.Length -ne 1 -or $keys[0].x -cne $pin.x -or $keys[0].y -cne $pin.y) { throw 'Unexpected public key in EXE.' }
$verifier = $assembly.GetType('MediaChat.SelfUpdateVerifier', $true)
$meta = $assembly.CreateInstance('MediaChat.SelfUpdateMetadata')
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
$payload = $verifier.GetMethod('CanonicalPayload', $flags).Invoke($null, @($meta, $keys[0].id))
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
    keyId = $keys[0].id
    algorithm = 'ECDSA-P256-SHA256'
    signature = [Convert]::ToBase64String($sig).TrimEnd('=').Replace('+','-').Replace('/','_')
    metadata = $meta
}
$json = [Text.Encoding]::UTF8.GetBytes(($envelope | ConvertTo-Json -Depth 4 -Compress))
$verifyArgs = [object[]]@($json, $keys, 'stable', [version]'0.0.0.0', [DateTimeOffset]::UtcNow, $null, $false, $null)
$null = $verifier.GetMethod('VerifyEnvelopeJson', $flags).Invoke($null, $verifyArgs)
$dest = Join-Path $root "build/releases/$Tag"
[IO.Directory]::CreateDirectory("$dest/files") | Out-Null
[IO.File]::WriteAllBytes("$dest/files/$($meta.sha256).exe", $bytes)
[IO.File]::WriteAllBytes("$dest/manifest.json", $json)
Write-Output "Verified signed update $Tag ($($meta.sha256))"
