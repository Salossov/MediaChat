param([Parameter(Mandatory)][ValidateSet('install','start')][string]$Action)

$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    $version, $digest = ((Get-Content -Raw -LiteralPath 'neoforge.txt').Trim() -split ' ')
    $argFile = "libraries/net/neoforged/neoforge/$version/win_args.txt"
    if ($env:JAVA_HOME) { $env:Path = "$(Join-Path $env:JAVA_HOME 'bin');$env:Path" }
    $java = Get-Command java.exe -ErrorAction SilentlyContinue
    $java21 = if ($java) {
        & {
            $ErrorActionPreference = 'Continue'
            java.exe -XshowSettings:properties -version 2>&1 | Select-String 'java.specification.version = 21\s*$'
        }
    }
    if (!$java21) {
        throw 'Java 21 is required.'
    }
    $mediaChatJars = @(
        if (Test-Path -LiteralPath 'mods' -PathType Container) {
            Get-ChildItem -LiteralPath 'mods' -File -Force -Filter '*.jar' | Where-Object {
                $_.Name -match '^(MediaChat|mediachat-[0-9]+(\.[0-9]+)+([+-][a-z0-9][a-z0-9.+-]*)?)\.jar$'
            }
        }
    )
    if ($mediaChatJars.Count -gt 1) { throw 'Multiple MediaChat JARs in mods. Keep exactly one.' }
    if (!$mediaChatJars.Count -or !$mediaChatJars[0].Length) { throw 'A MediaChat JAR is missing or empty in mods.' }

    if ($Action -eq 'install') {
        if (!(Test-Path -LiteralPath $argFile -PathType Leaf) -or !(Test-Path -LiteralPath 'run.bat' -PathType Leaf)) {
            if (Test-Path -LiteralPath 'run.bat') { throw 'A different or incomplete installation exists. Extract into a fresh directory.' }
            $installer = "neoforge-$version-installer.jar"
            if (!(Test-Path -LiteralPath $installer)) {
                Invoke-WebRequest -UseBasicParsing -Uri "https://maven.neoforged.net/releases/net/neoforged/neoforge/$version/$installer" -OutFile "$installer.part"
                Move-Item -LiteralPath "$installer.part" -Destination $installer
            }
            if ((Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash -ine $digest) { throw 'NeoForge installer checksum mismatch.' }
            & java.exe -jar $installer --installServer
            if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $argFile -PathType Leaf) -or !(Test-Path -LiteralPath 'run.bat' -PathType Leaf)) {
                throw 'NeoForge did not install.'
            }
        }
        if (!(Test-Path -LiteralPath 'server.env')) { Copy-Item -LiteralPath 'server.env.example' -Destination 'server.env' }
        if (!(Test-Path -LiteralPath 'server.properties')) {
            @('server-port=25565', 'online-mode=false', 'enforce-secure-profile=false') | Set-Content -Encoding ascii -LiteralPath 'server.properties'
        }
        if (!(Test-Path -LiteralPath 'eula.txt')) {
            @('# https://aka.ms/MinecraftEULA', 'eula=false') | Set-Content -Encoding ascii -LiteralPath 'eula.txt'
        }
        Write-Output "NeoForge $version installed. See README.md before starting."
        return
    }

    if (!(Test-Path -LiteralPath $argFile -PathType Leaf)) { throw 'Run install first.' }
    if (!(Test-Path -LiteralPath 'eula.txt') -or !(Select-String -Quiet -Pattern '^eula=true\s*$' -LiteralPath 'eula.txt')) {
        throw 'Read https://aka.ms/MinecraftEULA and set eula=true yourself if you agree.'
    }
    $settings = @{}
    foreach ($line in Get-Content -LiteralPath 'server.env') {
        if ($line -match '^(\s*|#.*)$') { continue }
        if ($line -cnotmatch '^(MEDIA_CHAT_URL|MEDIA_CHAT_SERVER_ID|MEDIA_CHAT_MIXED)=(.*)$') { throw 'Unrecognized setting in server.env.' }
        $settings[$Matches[1]] = $Matches[2]
    }
    if ($settings.MEDIA_CHAT_URL -notmatch '^https://[a-z0-9.-]+(:[0-9]+)?/?$') { throw 'Set MEDIA_CHAT_URL to the HTTPS origin.' }
    if ($settings.MEDIA_CHAT_SERVER_ID -cnotmatch '^[a-z0-9][a-z0-9_-]{0,47}$') { throw 'Invalid MEDIA_CHAT_SERVER_ID.' }
    if ($settings.MEDIA_CHAT_MIXED -cnotmatch '^(true|false)$') { throw 'Set MEDIA_CHAT_MIXED to true or false.' }
    $offline = Select-String -Quiet -Pattern '^online-mode=false\s*$' -LiteralPath 'server.properties'
    $online = Select-String -Quiet -Pattern '^online-mode=true\s*$' -LiteralPath 'server.properties'
    if (($settings.MEDIA_CHAT_MIXED -eq 'true' -and (!$offline -or $online)) -or ($settings.MEDIA_CHAT_MIXED -eq 'false' -and $offline)) {
        throw 'server.properties online-mode does not match MEDIA_CHAT_MIXED.'
    }
    $key = (Get-Content -Raw -LiteralPath 'server-key').TrimEnd("`r", "`n")
    if ([string]::IsNullOrWhiteSpace($key)) { throw 'Copy the backend server-key file into this directory.' }
    foreach ($name in $settings.Keys) { Set-Item -LiteralPath "Env:$name" -Value $settings[$name] }
    $env:MEDIA_CHAT_SERVER_KEY = $key
    try { & java.exe '@user_jvm_args.txt' "@$argFile" nogui; exit $LASTEXITCODE }
    finally { Remove-Item -LiteralPath Env:MEDIA_CHAT_SERVER_KEY -ErrorAction SilentlyContinue }
} finally { Pop-Location }
