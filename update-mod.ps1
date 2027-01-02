# Поместите этот файл рядом с папкой mods. Остановите Minecraft перед обновлением.
#requires -Version 5.1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Get-MediaChatVersion([string]$Path) {
    $archive = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $entry = $archive.GetEntry('META-INF/neoforge.mods.toml')
        if (!$entry) { return }
        if ($entry.Length -gt 1MB) { throw 'Слишком большой файл описания мода.' }
        $reader = [IO.StreamReader]::new($entry.Open())
        try { $toml = $reader.ReadToEnd() } finally { $reader.Dispose() }
        foreach ($section in [regex]::Split($toml, '(?m)^\s*\[\[mods\]\]\s*(?:#.*)?$') | Select-Object -Skip 1) {
            $fields = ($section -split '(?m)^\s*\[', 2)[0]
            if ($fields -cnotmatch '(?m)^\s*modId\s*=\s*["'']mediachat["'']\s*(?:#.*)?$') { continue }
            if ($fields -notmatch '(?m)^\s*version\s*=\s*["''](\d+\.\d+\.\d+(?:\.\d+)?)["'']\s*(?:#.*)?$') {
                throw 'Не удалось прочитать версию MediaChat.'
            }
            return [version]$Matches[1]
        }
    } finally { $archive.Dispose() }
}

function Find-MediaChatMods([string]$mods) {
    foreach ($file in Get-ChildItem -LiteralPath $mods -File -Filter '*.jar') {
        try { $version = Get-MediaChatVersion $file.FullName }
        catch { throw "Не удалось проверить $($file.Name). Закройте игру или сервер и проверьте JAR. $($_.Exception.Message)" }
        if ($version) { [pscustomobject]@{ File = $file; Version = $version } }
    }
}

function Update-MediaChatMod {
    $mods = Join-Path $PSScriptRoot 'mods'
    if (!(Test-Path -LiteralPath $mods -PathType Container)) {
        throw 'Положите update-mod.ps1 в корень Minecraft рядом с папкой mods.'
    }
    $installed = @(Find-MediaChatMods $mods)
    if (!$installed.Count) { throw 'В mods не найден установленный мод MediaChat для NeoForge.' }
    if ($installed.Count -gt 1) { throw "Найдено несколько копий MediaChat. Оставьте одну. $($installed.File.Name -join ', ')" }
    $file = $installed[0].File
    if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Обновление JAR по ссылке не поддерживается.' }
    $current = $installed[0].Version
    $originalHash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash
    Write-Host "Установлен MediaChat $current ($($file.Name))"
    $repo = 'Salossov/MediaChat'
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -UserAgent 'MediaChat-Mod-Updater' -TimeoutSec 20
    if ($release.tag_name -cnotmatch '^v(\d+\.\d+\.\d+\.\d+)$') { throw 'Неизвестный формат версии на GitHub.' }
    $latest = [version]$Matches[1]
    Write-Host "Последняя версия на GitHub – $latest"
    if ($current -ge $latest) { Write-Host 'Обновление не требуется.'; return }
    $answer = Read-Host "Обновить MediaChat с $current до ${latest}? Закройте игру или сервер перед продолжением [да/Нет]"
    if ($answer.Trim() -notmatch '^(да|д|yes|y)$') { Write-Host 'Обновление отменено.'; return }

    $base = "https://github.com/$repo/releases/download/v$latest"
    $checksums = Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS.txt" -TimeoutSec 30
    $sums = $checksums.Content
    if ($sums -is [byte[]]) { $sums = [Text.Encoding]::ASCII.GetString($sums) }
    $versionedName = "mediachat-$latest.jar"
    $pattern = '(?m)^([a-fA-F0-9]{64}) [ *](' + [regex]::Escape($versionedName) + '|mediachat\.jar)\r?$'
    $hashes = [regex]::Matches($sums, $pattern)
    if ($hashes.Count -ne 1) { throw 'В релизе нет однозначной контрольной суммы JAR для этой версии.' }
    $asset = $hashes[0].Groups[2].Value
    $temp = Join-Path $mods ('.mediachat-' + [guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Write-Host "Загрузка $asset..."
        Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile $temp -TimeoutSec 180
        if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $hashes[0].Groups[1].Value) {
            throw 'SHA-256 не совпадает. Скачанный файл отклонен.'
        }
        if ((Get-MediaChatVersion $temp) -ne $latest) { throw 'Содержимое JAR не соответствует релизу.' }
        $target = $file.FullName
        $active = @(Find-MediaChatMods $mods)
        if ($active.Count -ne 1 -or $active[0].File.FullName -ne $target -or
            (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -ne $originalHash) {
            throw 'Состав папки mods изменился. Повторите проверку.'
        }
        $backup = Join-Path $PSScriptRoot ("MediaChat-$current-" + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '.jar.bak')
        $rename = $file.Name -ne $versionedName
        $destination = Join-Path $mods $versionedName
        if ($rename -and (Test-Path -LiteralPath $destination)) { throw "Файл $versionedName уже существует." }
        [IO.File]::Replace($temp, $target, $backup)
        if ($rename) {
            try { [IO.File]::Move($target, $destination) }
            catch {
                [IO.File]::Replace($backup, $target, $null)
                throw
            }
        }
        Write-Host "MediaChat обновлен до $latest. Резервная копия – $backup" -ForegroundColor Green
    } finally {
        if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Update-MediaChatMod }
    catch {
        Write-Host $_.Exception.Message -ForegroundColor Red
        if ([Environment]::UserInteractive -and ![Console]::IsInputRedirected) { [void](Read-Host 'Нажмите Enter для выхода') }
        exit 1
    }
    if ([Environment]::UserInteractive -and ![Console]::IsInputRedirected) { [void](Read-Host 'Нажмите Enter для выхода') }
}
