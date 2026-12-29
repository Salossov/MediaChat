#requires -Version 7.4
[CmdletBinding()]
param([switch]$CopySecret)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'Use this command on the Windows signing workstation.' }
$dir = Join-Path $env:LOCALAPPDATA 'MediaChat/Signing'
$secretFile = Join-Path $dir 'updater-p256.dpapi'
$publicFile = Join-Path $PSScriptRoot '../desktop/updater-public.json'
$key = [Security.Cryptography.ECDsa]::Create([Security.Cryptography.ECCurve+NamedCurves]::nistP256)
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
function ConvertTo-KeyCoordinate([byte[]]$bytes) {
    [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+','-').Replace('/','_')
}
function Write-NewKeyFile([string]$path, [byte[]]$data) {
    $stream = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
    try { $stream.Write($data) } finally { $stream.Dispose() }
}
try {
    if (Test-Path -LiteralPath $secretFile) {
        $raw = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($secretFile), $null, $scope)
        $read = 0
        $key.ImportPkcs8PrivateKey($raw, [ref]$read)
        if ($read -ne $raw.Length) { throw 'Unexpected PKCS8 data.' }
    } else {
        if ($CopySecret -or (Test-Path -LiteralPath $publicFile)) { throw 'Local signing key missing. Refusing to replace release trust.' }
        [IO.Directory]::CreateDirectory($dir) | Out-Null
        $raw = $key.ExportPkcs8PrivateKey()
        Write-NewKeyFile $secretFile ([Security.Cryptography.ProtectedData]::Protect($raw, $null, $scope))
    }
    $point = $key.ExportParameters($false).Q
    $jwk = [ordered]@{ kty='EC'; crv='P-256'; x=(ConvertTo-KeyCoordinate $point.X); y=(ConvertTo-KeyCoordinate $point.Y) }
    if (Test-Path -LiteralPath $publicFile) {
        $stored = Get-Content -Raw -LiteralPath $publicFile | ConvertFrom-Json
        if ($stored.x -cne $jwk.x -or $stored.y -cne $jwk.y -or $stored.d) { throw 'Local and repository keys differ.' }
    } else {
        Write-NewKeyFile $publicFile ([Text.Encoding]::UTF8.GetBytes(($jwk | ConvertTo-Json -Compress) + "`n"))
    }
    if ($CopySecret) {
        Set-Clipboard -Value ([Convert]::ToBase64String($raw))
        Write-Output 'MEDIA_CHAT_SIGNING_KEY copied. Paste into Actions secrets and clear clipboard history.'
    } else {
        Write-Output "Public JWK ready. Private key protected by Windows DPAPI at $secretFile"
    }
} finally {
    if ($raw) { [Array]::Clear($raw, 0, $raw.Length) }
    $key.Dispose()
}
