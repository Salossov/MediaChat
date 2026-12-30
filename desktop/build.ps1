param([switch]$Test)
$ErrorActionPreference = 'Stop'
$out = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\build'))
$temp = Join-Path $out 'desktop'
[IO.Directory]::CreateDirectory($temp) | Out-Null
$sdk = dotnet --list-sdks | Where-Object { $_ -match '^10\.\d+\.\d+ ' } | Select-Object -Last 1
if ($sdk -notmatch '^(\S+) \[(.*)\]') { throw 'Install .NET SDK 10.' }
$compiler = Join-Path $Matches[2] "$($Matches[1])\Roslyn\bincore\csc.dll"
$ref = Join-Path ${env:ProgramFiles(x86)} 'Reference Assemblies\Microsoft\Framework\.NETFramework\v4.8'
if (!(Test-Path -LiteralPath "$ref\mscorlib.dll")) {
    $ref = Join-Path $env:windir 'Microsoft.NET\Framework64\v4.0.30319'
}
$flags = @('/nologo','/nostdlib+','/noconfig','/langversion:latest','/utf8output','/codepage:65001','/deterministic+','/optimize+','/warnaserror+')
foreach ($lib in 'mscorlib','System','System.Core','System.Security','System.Net.Http','System.IO.Compression','System.Windows.Forms','System.Drawing','System.Runtime.Serialization','System.Xml') {
    $flags += "/reference:$ref\$lib.dll"
}
$sources = @('Api.cs','Api.Packs.cs','Storage.cs','Profiles.cs','Installer.cs','OperationProgress.cs','PackArchive.cs','Diagnostics.cs','OptionalMods.cs','Window.cs') |
    ForEach-Object { Join-Path $PSScriptRoot $_ }
$sources += Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter 'Broker*.cs' | ForEach-Object FullName
$sources += Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter 'SelfUpdate*.cs' | ForEach-Object FullName
$sources += Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter 'Metrics*.cs' | ForEach-Object FullName
$sources = $sources | Select-Object -Unique
$version = (Get-Content -Raw -LiteralPath "$PSScriptRoot/version.txt").Trim()
if ($version -notmatch '^(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){3}$' -or
    @($version.Split('.') | Where-Object { [int]$_ -gt 65534 }).Count) { throw 'Invalid desktop/version.txt' }
$versionFile = Join-Path $temp 'Version.cs'
[IO.File]::WriteAllText($versionFile, "[assembly: System.Reflection.AssemblyVersion(`"$version`")]")
$sources += $versionFile
$pin = Join-Path $PSScriptRoot 'updater-public.json'
$public = Get-Content -Raw -LiteralPath $pin | ConvertFrom-Json
if ($public.kty -cne 'EC' -or $public.crv -cne 'P-256' -or $public.x -notmatch '^[A-Za-z0-9_-]{43}$' -or
    $public.y -notmatch '^[A-Za-z0-9_-]{43}$' -or ($public.PSObject.Properties.Name -join ',') -cne 'kty,crv,x,y') {
    throw 'Expected a public P-256 JWK in desktop/updater-public.json'
}
$resource = Join-Path $temp 'updater-public.json'
[IO.File]::WriteAllText($resource, ($public | ConvertTo-Json -Compress) + "`n", [Text.UTF8Encoding]::new($false))
$flags += "/resource:$resource,MediaChat.UpdatePublicKey"

Add-Type -AssemblyName System.Drawing
$sizes = 16,24,32,48,64,256
$icon = Join-Path $temp 'MediaChat.ico'
$writer = [IO.BinaryWriter]::new([IO.File]::Create($icon))
try {
    $writer.Write([uint16]0)
    $writer.Write([uint16]1)
    $writer.Write([uint16]$sizes.Length)
    $offset = 6 + 16 * $sizes.Length
    foreach ($size in $sizes) {
        $bmp = [Drawing.Bitmap]::new($size,$size)
        $g = [Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = 'AntiAlias'
        $g.ScaleTransform(($size/64),($size/64))
        $brush = [Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(50,81,210))
        $g.FillEllipse($brush,1,1,62,62)
        $g.FillPolygon([Drawing.Brushes]::White,[Drawing.Point[]]@(
            [Drawing.Point]::new(14,17),[Drawing.Point]::new(50,17),
            [Drawing.Point]::new(50,41),[Drawing.Point]::new(29,41),
            [Drawing.Point]::new(19,50),[Drawing.Point]::new(19,41),[Drawing.Point]::new(14,41)))
        foreach ($x in 19,29,39) { $g.FillEllipse($brush,$x,26,6,6) }
        $png = [IO.MemoryStream]::new()
        $bmp.Save($png,[Drawing.Imaging.ImageFormat]::Png)
        $writer.Write([byte]($size % 256))
        $writer.Write([byte]($size % 256))
        $writer.Write([uint16]0)
        $writer.Write([uint16]1)
        $writer.Write([uint16]32)
        $writer.Write([int]$png.Length)
        $writer.Write([int]$offset)
        $pos = $writer.BaseStream.Position
        $writer.BaseStream.Position = $offset
        $writer.Write($png.ToArray())
        $offset += $png.Length
        $writer.BaseStream.Position = $pos
        $png.Dispose()
        $g.Dispose()
        $bmp.Dispose()
        $brush.Dispose()
    }
} finally { $writer.Dispose() }
if ($Test) {
    & dotnet $compiler @flags /target:exe /main:MediaChat.Tests "/out:$temp\Tests.exe" @sources "$PSScriptRoot\Tests.cs"
    if ($LASTEXITCODE) { throw 'Test build failed.' }
    & "$temp\Tests.exe"
    if ($LASTEXITCODE) { throw 'Desktop tests failed.' }
    & dotnet $compiler @flags /target:exe /main:MediaChat.Integration "/out:$temp\Integration.exe" @sources "$PSScriptRoot\Integration.cs"
    if ($LASTEXITCODE) { throw 'Integration client build failed.' }
}
$publish = Join-Path $temp 'publish'
& dotnet publish "$PSScriptRoot\WinUI\MediaChat.WinUI.csproj" -c Release -o $publish
if ($LASTEXITCODE) { throw 'WinUI publish failed.' }
$exe = Join-Path $publish 'MediaChat.exe'
if ((Get-Item -LiteralPath $exe).VersionInfo.FileVersion -cne $version) { throw 'Unexpected desktop file version.' }
if ((Get-Item -LiteralPath $exe).Length -gt 256MB) { throw 'Desktop EXE exceeds the signed updater limit.' }
Copy-Item -LiteralPath $exe -Destination "$out\MediaChat.exe" -Force
Get-Item -LiteralPath "$out\MediaChat.exe" | Select-Object FullName,Length
