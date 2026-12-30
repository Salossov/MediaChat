#!/bin/sh
set -eu
umask 077

# Bootstrap Mihomo with secrets read exclusively from bind-mounted files.
# Never logs secret values and never persists rendered config outside tmpfs.

SUB_FILE="${PROXY_SUBSCRIPTION_URL_FILE:-/run/mediachat-proxy/subscription-url}"
TOKEN_FILE="${PROXY_TOKEN_FILE:-/run/mediachat-proxy/token}"
STATE_DIR="${PROXY_STATE_DIR:-/var/lib/mihomo}"
HWID_FILE="${PROXY_HWID_FILE:-$STATE_DIR/device-id}"
CFG_ROOT="${PROXY_CONFIG_DIR:-/run/mihomo-config}"
INTERVAL="${PROXY_SUBSCRIPTION_INTERVAL:-3600}"
SIZE_LIMIT="${PROXY_PROVIDER_SIZE_LIMIT:-5242880}"
SUB_USER_AGENT="${PROXY_SUBSCRIPTION_USER_AGENT:-mihomo/1.19.36}"

die() {
  printf 'outbound-proxy: %s\n' "$1" >&2
  exit 1
}

is_uint() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
    *) return 0 ;;
  esac
}

is_uint "$INTERVAL" && [ "$INTERVAL" -ge 60 ] || die "PROXY_SUBSCRIPTION_INTERVAL must be an integer >= 60"
is_uint "$SIZE_LIMIT" && [ "$SIZE_LIMIT" -ge 1024 ] || die "PROXY_PROVIDER_SIZE_LIMIT must be an integer >= 1024"

[ -f "$SUB_FILE" ] && [ ! -d "$SUB_FILE" ] || die "missing subscription URL file at $SUB_FILE (create a regular file before starting)"
[ -r "$SUB_FILE" ] || die "subscription URL file is not readable: $SUB_FILE"

[ -f "$TOKEN_FILE" ] && [ ! -d "$TOKEN_FILE" ] || die "missing controller token file at $TOKEN_FILE (create a regular file before starting)"
[ -r "$TOKEN_FILE" ] || die "controller token file is not readable: $TOKEN_FILE"

[ -d "$STATE_DIR" ] && [ -w "$STATE_DIR" ] || die "state directory is not writable: $STATE_DIR"
mkdir -p -m 0700 "$STATE_DIR/providers"

[ -d "$CFG_ROOT" ] && [ -w "$CFG_ROOT" ] || die "config tmpfs directory is not writable: $CFG_ROOT"

check_no_nul_and_size() {
  file="$1"
  max_bytes="$2"
  label="$3"
  raw_bytes="$(wc -c < "$file" | tr -d '[:space:]')"
  is_uint "$raw_bytes" && [ "$raw_bytes" -gt 0 ] || die "$label file is empty"
  [ "$raw_bytes" -le "$max_bytes" ] || die "$label file exceeds maximum size ($max_bytes bytes)"
  clean_bytes="$(tr -d '\000' < "$file" | wc -c | tr -d '[:space:]')"
  [ "$raw_bytes" = "$clean_bytes" ] || die "$label file contains invalid NUL bytes"
}

check_no_nul_and_size "$SUB_FILE" 8192 "subscription URL"
check_no_nul_and_size "$TOKEN_FILE" 256 "controller token"

ensure_hwid_file() {
  if [ -e "$HWID_FILE" ] || [ -L "$HWID_FILE" ]; then
    [ -f "$HWID_FILE" ] && [ ! -d "$HWID_FILE" ] || die "device ID path must be a regular file: $HWID_FILE"
    [ -r "$HWID_FILE" ] || die "device ID file is not readable: $HWID_FILE"
    check_no_nul_and_size "$HWID_FILE" 256 "device ID"
    return 0
  fi
  hwid_dir="$(dirname "$HWID_FILE")"
  [ -d "$hwid_dir" ] && [ -w "$hwid_dir" ] || die "device ID directory is not writable: $hwid_dir"
  [ -r /proc/sys/kernel/random/uuid ] || die "cannot generate device ID: /proc/sys/kernel/random/uuid unavailable"
  tmp_hwid="$HWID_FILE.tmp.$$"
  rm -f "$tmp_hwid"
  tr 'a-z' 'A-Z' < /proc/sys/kernel/random/uuid > "$tmp_hwid"
  chmod 0600 "$tmp_hwid"
  mv -f "$tmp_hwid" "$HWID_FILE"
  check_no_nul_and_size "$HWID_FILE" 256 "device ID"
}

ensure_hwid_file

CFG_DIR="$CFG_ROOT/s"
CFG_FILE="$CFG_DIR/config.yaml"
rm -rf "$CFG_DIR"
mkdir -m 0700 "$CFG_DIR"

emit_yaml_token() {
  awk '
    {
      if (NR > 1) { bad = 1; exit 1 }
      sub(/\r$/, "")
      if ($0 !~ /^[A-Za-z0-9._~-]{32,128}$/) { bad = 1; exit 1 }
      printf "\047%s\047\n", $0
      ok = 1
    }
    END { if (bad || NR != 1 || !ok) exit 1 }
  ' "$TOKEN_FILE"
}

emit_yaml_url() {
  awk '
    {
      if (NR > 1) { bad = 1; exit 1 }
      sub(/\r$/, "")
      if (length($0) == 0 || length($0) > 8192) { bad = 1; exit 1 }
      if ($0 ~ /[[:space:]\001-\037\177]/) { bad = 1; exit 1 }
      if ($0 !~ /^https:\/\/([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:]+\])(:[0-9]{1,5})?([\/?#].*)?$/) { bad = 1; exit 1 }
      gsub(/\047/, "\047\047")
      printf "\047%s\047\n", $0
      ok = 1
    }
    END { if (bad || NR != 1 || !ok) exit 1 }
  ' "$SUB_FILE"
}

emit_yaml_hwid() {
  awk '
    {
      if (NR > 1) { bad = 1; exit 1 }
      sub(/\r$/, "")
      if ($0 !~ /^[A-Za-z0-9._-]{8,128}$/) { bad = 1; exit 1 }
      printf "\047%s\047\n", $0
      ok = 1
    }
    END { if (bad || NR != 1 || !ok) exit 1 }
  ' "$HWID_FILE"
}

emit_yaml_ua() {
  printf '%s\n' "$SUB_USER_AGENT" | awk '
    {
      if (NR > 1) { bad = 1; exit 1 }
      sub(/\r$/, "")
      if (length($0) == 0 || length($0) > 256) { bad = 1; exit 1 }
      if ($0 ~ /[^ -~]/) { bad = 1; exit 1 }
      gsub(/\047/, "\047\047")
      printf "\047%s\047\n", $0
      ok = 1
    }
    END { if (bad || NR != 1 || !ok) exit 1 }
  '
}

HWID_YAML="$(emit_yaml_hwid)" || die "device ID file must contain a single line of 8-128 characters matching [A-Za-z0-9._-]"
UA_YAML="$(emit_yaml_ua)" || die "PROXY_SUBSCRIPTION_USER_AGENT must be 1-256 printable ASCII characters on a single line"

{
  cat <<'EOF'
mixed-port: 7890
allow-lan: true
bind-address: "*"
lan-allowed-ips:
  - 127.0.0.1/32
  - 10.0.0.0/8
  - 172.16.0.0/12
  - 192.168.0.0/16
  - ::1/128
  - fc00::/7
mode: rule
ipv6: false
log-level: silent
unified-delay: true
external-controller: 0.0.0.0:9090
EOF
  printf 'secret: '
  if ! emit_yaml_token; then
    rm -f "$CFG_FILE"
    die "controller token file must be a single line matching [A-Za-z0-9._~-]{32,128}"
  fi
  cat <<'EOF'
profile:
  store-selected: true
  store-fake-ip: false
dns:
  enable: false
proxy-providers:
  subscription:
    type: http
EOF
  printf '    url: '
  if ! emit_yaml_url; then
    rm -f "$CFG_FILE"
    die "subscription URL file must contain a single https:// URL with no whitespace or control characters"
  fi
  cat <<EOF
    path: ./providers/subscription.data
    proxy: DIRECT
    interval: $INTERVAL
    size-limit: $SIZE_LIMIT
    exclude-type: "direct"
    header:
      User-Agent:
        - $UA_YAML
      x-hwid:
        - $HWID_YAML
      X-Device-ID:
        - $HWID_YAML
      x-device-os:
        - 'Linux'
    health-check:
      enable: true
      url: https://www.gstatic.com/generate_204
      interval: 300
      timeout: 5000
      lazy: true
      expected-status: 204
proxy-groups:
  - name: MediaChat
    type: select
    proxies:
      - REJECT
    use:
      - subscription
    empty-fallback: REJECT
rules:
  - MATCH,MediaChat
EOF
} > "$CFG_FILE"

chmod 0600 "$CFG_FILE"
exec /mihomo -d "$STATE_DIR" -f "$CFG_FILE"
