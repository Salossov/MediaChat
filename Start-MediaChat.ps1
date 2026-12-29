<#
.SYNOPSIS
Локальный запуск готового сайта и бэкенда MediaChat.

.DESCRIPTION
Проверяет наличие Bun, зависимостей бэкенда, собранного сайта, настольного клиента и JAR мода.
Запускает backend/index.ts через Bun с рабочей директорией backend.
Не генерирует и не печатает секреты, не открывает браузер или Minecraft,
не устанавливает пакеты глобально.

.PARAMETER CheckOnly
Выполняет только проверку окружения и артефактов без запуска сервера.
#>
[CmdletBinding()]
param(
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'

try {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
} catch {
}

function Write-StatusLine {
    param(
        [Parameter(Mandatory = $true)][string]$Tag,
        [Parameter(Mandatory = $true)][string]$Text,
        [ConsoleColor]$Color = [ConsoleColor]::Gray
    )
    Write-Host ("[{0}] {1}" -f $Tag, $Text) -ForegroundColor $Color
}

function Resolve-FromBase {
    param(
        [Parameter(Mandatory = $true)][string]$PathValue,
        [Parameter(Mandatory = $true)][string]$BaseDir
    )
    if ([System.IO.Path]::IsPathRooted($PathValue)) {
        return [System.IO.Path]::GetFullPath($PathValue)
    }
    return [System.IO.Path]::GetFullPath((Join-Path -Path $BaseDir -ChildPath $PathValue))
}

$rootDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($rootDir)) {
    $rootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
}
$rootDir = [System.IO.Path]::GetFullPath($rootDir)
$backendDir = Join-Path -Path $rootDir -ChildPath 'backend'
$backendEntry = Join-Path -Path $backendDir -ChildPath 'index.ts'
$backendNodeModules = Join-Path -Path $backendDir -ChildPath 'node_modules'
$webAppJs = Join-Path -Path $rootDir -ChildPath 'web\generated\site\app.js'
$webIndexHtml = Join-Path -Path $rootDir -ChildPath 'web\index.html'
$webAppCss = Join-Path -Path $rootDir -ChildPath 'web\generated\site\app.css'
$webCodecsJs = Join-Path -Path $rootDir -ChildPath 'web\generated\codecs.js'
$desktopExe = Join-Path -Path $rootDir -ChildPath 'build\MediaChat.exe'
$modJar = Join-Path -Path $rootDir -ChildPath 'build\libs\mediachat-0.1.0-preview.jar'

Write-Host 'MediaChat - локальный запуск сайта и бэкенда' -ForegroundColor Cyan
Write-Host ("Корень проекта: {0}" -f $rootDir)
Write-Host ''

$hasFatalError = $false
$warnings = New-Object System.Collections.Generic.List[string]

$portRaw = $env:MEDIA_CHAT_PORT
$port = 3210
$portSource = 'по умолчанию'
if (-not [string]::IsNullOrWhiteSpace($portRaw)) {
    $parsedPort = 0
    if (-not [int]::TryParse($portRaw.Trim(), [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
        Write-StatusLine -Tag 'ОШИБКА' -Text ("Некорректное значение MEDIA_CHAT_PORT: '{0}'. Укажите целое число от 1 до 65535." -f $portRaw) -Color Red
        exit 1
    }
    $port = $parsedPort
    $portSource = 'MEDIA_CHAT_PORT'
}

$urlRaw = $env:MEDIA_CHAT_URL
$urlSource = 'по умолчанию'
$origin = "http://127.0.0.1:$port"
if (-not [string]::IsNullOrWhiteSpace($urlRaw)) {
    $parsedUri = $null
    if (-not [System.Uri]::TryCreate($urlRaw.Trim(), [System.UriKind]::Absolute, [ref]$parsedUri) -or ($parsedUri.Scheme -ne 'http' -and $parsedUri.Scheme -ne 'https')) {
        Write-StatusLine -Tag 'ОШИБКА' -Text ("Некорректное значение MEDIA_CHAT_URL: '{0}'. Укажите полный адрес http:// или https://." -f $urlRaw) -Color Red
        exit 1
    }
    $origin = $parsedUri.GetLeftPart([System.UriPartial]::Authority)
    $urlSource = 'MEDIA_CHAT_URL'

    $hostLower = $parsedUri.Host.ToLowerInvariant()
    if ($hostLower -ne '127.0.0.1' -and $hostLower -ne 'localhost' -and $hostLower -ne '::1' -and $hostLower -ne '[::1]') {
        $warnings.Add("MEDIA_CHAT_URL указывает на '$($parsedUri.Host)', но backend/index.ts всегда слушает только 127.0.0.1:$port и проверяет заголовок Host.")
    }
    if ($parsedUri.Port -ne $port) {
        $warnings.Add("Порт в MEDIA_CHAT_URL ($($parsedUri.Port)) отличается от порта прослушивания ($port). Задайте одинаковый порт или проверьте прокси.")
    }
    if (-not [string]::IsNullOrEmpty($parsedUri.AbsolutePath) -and $parsedUri.AbsolutePath -ne '/') {
        $warnings.Add("Путь из MEDIA_CHAT_URL игнорируется: backend/index.ts использует только origin ($origin).")
    }
}

$dataRaw = $env:MEDIA_CHAT_DATA
$dataSource = 'по умолчанию'
if ([string]::IsNullOrWhiteSpace($dataRaw)) {
    $dataDir = [System.IO.Path]::GetFullPath((Join-Path -Path $rootDir -ChildPath 'data'))
} else {
    $dataSource = 'MEDIA_CHAT_DATA'
    $trimmedData = $dataRaw.Trim()
    if (-not [System.IO.Path]::IsPathRooted($trimmedData)) {
        $dataDir = Resolve-FromBase -PathValue $trimmedData -BaseDir $backendDir
        $warnings.Add("MEDIA_CHAT_DATA задан относительным путем. Поскольку рабочая директория процесса backend, путь разрешен как: $dataDir")
    } else {
        $dataDir = [System.IO.Path]::GetFullPath($trimmedData)
    }
}
$modsDir = Join-Path -Path $dataDir -ChildPath 'mods'

Write-Host 'Параметры запуска:' -ForegroundColor White
Write-Host ("  Адрес прослушивания: http://127.0.0.1:{0} ({1})" -f $port, $portSource)
Write-Host ("  Origin сайта и API:  {0} ({1})" -f $origin, $urlSource)
Write-Host ("  Каталог данных:      {0} ({1})" -f $dataDir, $dataSource)
Write-Host ("  Каталог модов:       {0}" -f $modsDir)
Write-Host ''

Write-Host 'Проверка компонентов:' -ForegroundColor White

$bunCommand = Get-Command -Name 'bun' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$bunExe = $null
if ($null -ne $bunCommand) {
    $bunExe = $bunCommand.Source
    $bunVersion = ''
    try {
        $bunVersion = (& $bunExe --version 2>$null | Select-Object -First 1)
    } catch {
        $bunVersion = ''
    }
    if (-not [string]::IsNullOrWhiteSpace($bunVersion)) {
        Write-StatusLine -Tag 'OK' -Text ("Bun {0}: {1}" -f $bunVersion.Trim(), $bunExe) -Color Green
    } else {
        Write-StatusLine -Tag 'OK' -Text ("Bun: {0}" -f $bunExe) -Color Green
    }
} else {
    Write-StatusLine -Tag 'НЕТ' -Text 'Bun не найден в PATH. Установите Bun (https://bun.sh) и перезапустите терминал.' -Color Red
    $hasFatalError = $true
}

if (Test-Path -LiteralPath $backendEntry -PathType Leaf) {
    Write-StatusLine -Tag 'OK' -Text ("backend/index.ts: {0}" -f $backendEntry) -Color Green
} else {
    Write-StatusLine -Tag 'НЕТ' -Text ("Не найден backend/index.ts: {0}" -f $backendEntry) -Color Red
    $hasFatalError = $true
}

if (Test-Path -LiteralPath $backendNodeModules -PathType Container) {
    Write-StatusLine -Tag 'OK' -Text 'backend/node_modules: найден' -Color Green
} else {
    Write-StatusLine -Tag 'НЕТ' -Text 'backend/node_modules: отсутствует (обязательно для запуска бэкенда).' -Color Red
    Write-Host '       Установка локальных зависимостей из корня проекта:' -ForegroundColor Yellow
    Write-Host '         Push-Location -LiteralPath ".\backend"; bun install; Pop-Location' -ForegroundColor Yellow
    $hasFatalError = $true
}

if (Test-Path -LiteralPath $webAppJs -PathType Leaf) {
    Write-StatusLine -Tag 'OK' -Text 'web/generated/site/app.js: найден' -Color Green
} else {
    Write-StatusLine -Tag 'НЕТ' -Text 'web/generated/site/app.js: отсутствует (обязательно для работы сайта).' -Color Red
    Write-Host '       Сборка сайта из корня проекта (нужны Node.js 24 и npm):' -ForegroundColor Yellow
    Write-Host '         npm ci --prefix web' -ForegroundColor Yellow
    Write-Host '         npm run build --prefix web' -ForegroundColor Yellow
    $hasFatalError = $true
}

foreach ($extraWeb in @(
    @{ Path = $webIndexHtml; Label = 'web/index.html' },
    @{ Path = $webAppCss; Label = 'web/generated/site/app.css' },
    @{ Path = $webCodecsJs; Label = 'web/generated/codecs.js' }
)) {
    if (-not (Test-Path -LiteralPath $extraWeb.Path -PathType Leaf)) {
        $warnings.Add("Отсутствует $($extraWeb.Label). Выполните: npm run build --prefix web")
    }
}

if (Test-Path -LiteralPath $desktopExe -PathType Leaf) {
    Write-StatusLine -Tag 'OK' -Text 'build/MediaChat.exe: найден' -Color Green
} else {
    Write-StatusLine -Tag 'ОПЦ' -Text 'build/MediaChat.exe: не найден (скачивание настольного клиента будет недоступно).' -Color Yellow
    Write-Host '       Сборка и проверка на Windows (.NET SDK 10, .NET Framework 4.8, PowerShell 7):' -ForegroundColor Yellow
    Write-Host '         pwsh -NoProfile -File .\desktop\build.ps1 -Test' -ForegroundColor Yellow
}

if (Test-Path -LiteralPath $modJar -PathType Leaf) {
    Write-StatusLine -Tag 'OK' -Text 'build/libs/mediachat-0.1.0-preview.jar: найден' -Color Green
} else {
    Write-StatusLine -Tag 'ОПЦ' -Text 'build/libs/mediachat-0.1.0-preview.jar: не найден (в сборке модов не будет встроенного MediaChat.jar).' -Color Yellow
    Write-Host '       Сборка мода из корня проекта (нужен JDK 21):' -ForegroundColor Yellow
    Write-Host '         .\gradlew.bat build' -ForegroundColor Yellow
}

if (Test-Path -LiteralPath $modsDir -PathType Container) {
    Write-StatusLine -Tag 'OK' -Text ("Каталог модов существует: {0}" -f $modsDir) -Color Green
} else {
    Write-StatusLine -Tag 'ИНФО' -Text ("Каталог модов пока не создан; бэкенд создаст его при запуске: {0}" -f $modsDir) -Color DarkGray
}

Write-Host ''

if ($warnings.Count -gt 0) {
    Write-Host 'Предупреждения:' -ForegroundColor Yellow
    foreach ($warning in $warnings) {
        Write-StatusLine -Tag 'ВНИМ' -Text $warning -Color Yellow
    }
    Write-Host ''
}

Write-Host 'Важно:' -ForegroundColor White
Write-Host ("  - Локальный адрес http://127.0.0.1:{0} доступен только на этом ПК (сервер слушает 127.0.0.1)." -f $port)
Write-Host '  - Первый зарегистрированный аккаунт автоматически получает роль "Владелец".'
Write-Host ("  - Дополнительные JAR модов копируйте прямо в {0} (без подпапок)." -f $modsDir)
Write-Host '    Файл MediaChat.jar в этом каталоге заменит встроенный build/libs/mediachat-0.1.0-preview.jar.'
Write-Host '  - Скрипт не генерирует и не выводит секреты (MEDIA_CHAT_SERVER_KEY, MICROSOFT_CLIENT_SECRET),'
Write-Host '    не запускает браузер или Minecraft и ничего не устанавливает глобально.'
Write-Host ''

if ($CheckOnly) {
    if ($hasFatalError) {
        Write-StatusLine -Tag 'ИТОГ' -Text 'Проверка не пройдена: устраните пункты [НЕТ] выше.' -Color Red
        exit 1
    }
    Write-StatusLine -Tag 'ИТОГ' -Text 'Проверка пройдена (-CheckOnly). Сервер не запускался.' -Color Green
    exit 0
}

if ($hasFatalError) {
    Write-StatusLine -Tag 'СТОП' -Text 'Запуск отменен: отсутствуют обязательные компоненты.' -Color Red
    exit 1
}

Write-Host ("Команда запуска (cwd: backend): bun run `"{0}`"" -f $backendEntry) -ForegroundColor DarkGray
Write-Host 'Для остановки сервера нажмите Ctrl+C.' -ForegroundColor Cyan
Write-Host ''

$exitCode = 0
Push-Location -LiteralPath $backendDir
try {
    & $bunExe 'run' $backendEntry
    if ($null -ne $LASTEXITCODE) {
        $exitCode = [int]$LASTEXITCODE
    }
} finally {
    Pop-Location
}

exit $exitCode
