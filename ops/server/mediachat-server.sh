#!/bin/sh
set -eu
cd -- "$(dirname -- "$0")"

fail() { printf '%s\n' "$*" >&2; exit 1; }

check_mediachat_jar() {
    mediachat_jar=''
    for candidate in mods/*.[jJ][aA][rR]; do
        [ -f "$candidate" ] || continue
        printf '%s\n' "${candidate##*/}" | grep -Eiq '^(MediaChat|mediachat-[0-9]+(\.[0-9]+)+([+-][a-z0-9][a-z0-9.+-]*)?)\.jar$' || continue
        [ -z "$mediachat_jar" ] || fail 'Multiple MediaChat JARs in mods. Keep exactly one.'
        mediachat_jar="$candidate"
    done
    [ -n "$mediachat_jar" ] && [ -s "$mediachat_jar" ] || fail 'A MediaChat JAR is missing or empty in mods.'
}

read -r version digest < neoforge.txt
args="libraries/net/neoforged/neoforge/$version/unix_args.txt"

if [ -n "${JAVA_HOME:-}" ]; then
    PATH="$JAVA_HOME/bin:$PATH"
    export PATH
fi
java -XshowSettings:properties -version 2>&1 | grep -Eq 'java.specification.version = 21[[:space:]]*$' || fail 'Java 21 is required.'

case "${1:-}" in
    install)
        check_mediachat_jar
        if [ ! -s "$args" ] || [ ! -f run.sh ]; then
            [ ! -f run.sh ] || fail 'A different or incomplete installation exists. Extract into a fresh directory.'
            installer="neoforge-$version-installer.jar"
            if [ ! -f "$installer" ]; then
                curl -fLSs --retry 2 -o "$installer.part" "https://maven.neoforged.net/releases/net/neoforged/neoforge/$version/$installer"
                mv -- "$installer.part" "$installer"
            fi
            printf '%s  %s\n' "$digest" "$installer" | sha256sum --check || fail 'NeoForge installer checksum mismatch.'
            java -jar "$installer" --installServer
            [ -s "$args" ] && [ -f run.sh ] || fail 'NeoForge did not install.'
        fi
        [ -f server.env ] || cp -- server.env.example server.env
        if [ ! -e server.properties ]; then
            printf 'server-port=25565\nonline-mode=false\nenforce-secure-profile=false\n' > server.properties
        fi
        [ -e eula.txt ] || printf '# https://aka.ms/MinecraftEULA\neula=false\n' > eula.txt
        printf 'NeoForge %s installed. See README.md before starting.\n' "$version"
        ;;
    start)
        [ -s "$args" ] && [ -f run.sh ] || fail 'Run install first.'
        check_mediachat_jar
        grep -Eq '^eula=true[[:space:]]*$' eula.txt || fail 'Read https://aka.ms/MinecraftEULA and set eula=true yourself if you agree.'
        [ -f server.env ] || fail 'server.env is missing.'
        unset MEDIA_CHAT_URL MEDIA_CHAT_SERVER_ID MEDIA_CHAT_MIXED MEDIA_CHAT_SERVER_KEY
        while IFS= read -r line || [ -n "$line" ]; do
            line=$(printf '%s' "$line" | tr -d '\r')
            case "$line" in
                ''|'#'*) ;;
                MEDIA_CHAT_URL=*|MEDIA_CHAT_SERVER_ID=*|MEDIA_CHAT_MIXED=*) export "$line" ;;
                *) fail 'Unrecognized setting in server.env.' ;;
            esac
        done < server.env
        printf '%s\n' "${MEDIA_CHAT_URL:-}" | grep -Eq '^https://[a-zA-Z0-9.-]+(:[0-9]+)?/?$' || fail 'Set MEDIA_CHAT_URL to the HTTPS origin.'
        printf '%s\n' "${MEDIA_CHAT_SERVER_ID:-}" | grep -Eq '^[a-z0-9][a-z0-9_-]{0,47}$' || fail 'Invalid MEDIA_CHAT_SERVER_ID.'
        case "${MEDIA_CHAT_MIXED:-}" in
            true)
                grep -Eq '^online-mode=false[[:space:]]*$' server.properties && ! grep -Eq '^online-mode=true[[:space:]]*$' server.properties || fail 'Set online-mode=false for mixed login.'
                ;;
            false)
                ! grep -Eq '^online-mode=false[[:space:]]*$' server.properties || fail 'Set online-mode=true for licensed-only login.'
                ;;
            *) fail 'Set MEDIA_CHAT_MIXED to true or false.' ;;
        esac
        [ -s server-key ] || fail 'Copy the backend server-key file into this directory.'
        MEDIA_CHAT_SERVER_KEY=$(tr -d '\r' < server-key)
        [ -n "$MEDIA_CHAT_SERVER_KEY" ] || fail 'server-key is empty.'
        export MEDIA_CHAT_SERVER_KEY
        exec sh ./run.sh nogui
        ;;
    *) fail 'Usage: sh mediachat-server.sh install|start' ;;
esac
