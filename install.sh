#!/usr/bin/env bash
# ArnexBrain installer: measures the host, lets you pick components, writes .env and starts
# the stack with Docker Compose.
#
#   curl -fsSL https://raw.githubusercontent.com/fyildirim-debug/ArnexBrain/main/install.sh | sudo bash
#   sudo ./install.sh                      # interactive
#   sudo ./install.sh --yes --domain brain.example.com --email you@example.com
#   ./install.sh --help
set -euo pipefail

REPO_URL="${ARNEX_REPO_URL:-https://github.com/fyildirim-debug/ArnexBrain.git}"
BRANCH="${ARNEX_BRANCH:-main}"

# ---------- defaults (flags override, prompts fill the rest) ----------
INSTALL_DIR=""
YES=0
DRY=0
ACTION="install"
DOMAIN=""
NO_DOMAIN=0
EMAIL=""
PASSWORD=""
SEMANTIC=""      # auto | full | small | off
IMAGES=""        # on | off
WEB=""           # on | off
ROUTER=""        # on | off
API_EDITOR=""    # on | off
STORE=""         # file | appwrite
APPWRITE_ENDPOINT=""
APPWRITE_PROJECT="arnexbrain"
APPWRITE_API_KEY=""
PORT="8787"
SWAP=""          # on | off
OWNER_NAME=""
UTC_OFFSET=""
RESTORE_FILE=""
OVERWRITE=0

# ---------- output helpers ----------
if [ -t 1 ]; then B=$'\033[1m'; D=$'\033[2m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; C=$'\033[36m'; N=$'\033[0m'; else B=""; D=""; G=""; Y=""; R=""; C=""; N=""; fi
say()  { printf '%s\n' "$*"; }
step() { printf '\n%s==>%s %s%s%s\n' "$C" "$N" "$B" "$*" "$N"; }
ok()   { printf '  %s✓%s %s\n' "$G" "$N" "$*"; }
warn() { printf '  %s!%s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%serror:%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
ArnexBrain installer

Usage: install.sh [options]

  -y, --yes                 Unattended: take the recommended value for everything not given
      --dir PATH            Install directory (default: this checkout, or /opt/arnexbrain)
      --domain NAME         Public domain; enables HTTPS through Caddy and Let's Encrypt
      --no-domain           No domain: serve plain HTTP on the host port
      --port N              Host port without a domain (default 8787)
      --email ADDR          Panel admin e-mail
      --password PASS       Panel admin password (generated when omitted)
      --owner NAME          Your first name; the brain writes memory entries about you with it
      --utc-offset HOURS    Your time zone as an offset from UTC (default: this host's)

  Components
      --semantic MODE       Local embedding model for semantic search: auto | full | small | off
      --images on|off       Image generation and the ChatGPT brain provider (Codex CLI)
      --web on|off          Web reading skill
      --router on|off       Tool router (brain_route)
      --api-editor on|off   Panel editor for your own HTTP API skills
      --swap on|off         Create a 2 GB swap file when the host has little memory

  Storage
      --store file|appwrite Where data lives (default file)
      --appwrite-endpoint URL, --appwrite-project ID, --appwrite-key KEY

  Other
      --update              Pull the latest version and rebuild an existing install
      --status              Show container state and health
      --backups             List the local backups
      --restore [NAME]      Restore a backup (default: the newest): stops the server, adds the
                            rows that are missing and starts it again
      --overwrite           With --restore: write the backup over rows that already exist
      --dry-run             Print the plan and the .env that would be written; change nothing
  -h, --help

Without --yes the installer asks about every choice and shows what it recommends for this host.
EOF
}

onoff() { case "$1" in on|off) printf '%s' "$1" ;; yes|true|1) printf on ;; no|false|0) printf off ;; *) die "expected on or off, got '$1'" ;; esac; }

while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) YES=1 ;;
    --dir) INSTALL_DIR="${2:?--dir needs a path}"; shift ;;
    --domain) DOMAIN="${2:?--domain needs a name}"; shift ;;
    --no-domain) NO_DOMAIN=1 ;;
    --port) PORT="${2:?--port needs a number}"; shift ;;
    --email) EMAIL="${2:?--email needs an address}"; shift ;;
    --password) PASSWORD="${2:?--password needs a value}"; shift ;;
    --owner) OWNER_NAME="${2:?--owner needs a name}"; shift ;;
    --utc-offset) UTC_OFFSET="${2:?--utc-offset needs a number of hours}"; shift ;;
    --semantic) SEMANTIC="${2:?--semantic needs a mode}"; shift ;;
    --images) IMAGES="$(onoff "${2:?}")"; shift ;;
    --web) WEB="$(onoff "${2:?}")"; shift ;;
    --router) ROUTER="$(onoff "${2:?}")"; shift ;;
    --api-editor) API_EDITOR="$(onoff "${2:?}")"; shift ;;
    --swap) SWAP="$(onoff "${2:?}")"; shift ;;
    --store) STORE="${2:?--store needs file or appwrite}"; shift ;;
    --appwrite-endpoint) APPWRITE_ENDPOINT="${2:?}"; shift ;;
    --appwrite-project) APPWRITE_PROJECT="${2:?}"; shift ;;
    --appwrite-key) APPWRITE_API_KEY="${2:?}"; shift ;;
    --update) ACTION="update" ;;
    --status) ACTION="status" ;;
    --backups) ACTION="backups" ;;
    --restore) ACTION="restore"; case "${2:-}" in ""|-*) ;; *) RESTORE_FILE="$2"; shift ;; esac ;;
    --overwrite) OVERWRITE=1 ;;
    --dry-run) DRY=1 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done

case "$SEMANTIC" in ""|auto|full|small|off) ;; *) die "--semantic must be auto, full, small or off" ;; esac
case "$STORE" in ""|file|appwrite) ;; *) die "--store must be file or appwrite" ;; esac
case "$PORT" in ''|*[!0-9]*) die "--port must be a number" ;; esac
[ -n "$DOMAIN" ] && [ "$NO_DOMAIN" = 1 ] && die "--domain and --no-domain exclude each other"

# ---------- prompts (read from the terminal even when the script itself comes from a pipe) ----------
TTY=""
if [ "$YES" = 0 ]; then
  if [ -t 0 ]; then TTY="/dev/stdin"; elif [ -r /dev/tty ] && [ -w /dev/tty ]; then TTY="/dev/tty"; fi
  [ -z "$TTY" ] && [ "$ACTION" = install ] && die "no terminal to ask questions on; run with --yes (and the flags you want) for an unattended install"
fi

ask() { # ask VAR "Question" "default"
  local __var="$1" __q="$2" __def="${3:-}" __ans=""
  if [ "$YES" = 1 ]; then printf -v "$__var" '%s' "$__def"; return; fi
  if [ -n "$__def" ]; then printf '  %s %s[%s]%s: ' "$__q" "$D" "$__def" "$N"; else printf '  %s: ' "$__q"; fi
  IFS= read -r __ans < "$TTY" || true
  printf -v "$__var" '%s' "${__ans:-$__def}"
}

ask_secret() { # ask_secret VAR "Question"
  local __var="$1" __q="$2" __ans=""
  if [ "$YES" = 1 ]; then printf -v "$__var" '%s' ""; return; fi
  printf '  %s: ' "$__q"
  IFS= read -rs __ans < "$TTY" || true
  printf '\n'
  printf -v "$__var" '%s' "$__ans"
}

ask_onoff() { # ask_onoff VAR "Question" on|off
  local __var="$1" __q="$2" __def="$3" __ans="" __hint="Y/n"
  [ "$__def" = off ] && __hint="y/N"
  if [ "$YES" = 1 ]; then printf -v "$__var" '%s' "$__def"; return; fi
  while :; do
    printf '  %s %s[%s]%s: ' "$__q" "$D" "$__hint" "$N"
    IFS= read -r __ans < "$TTY" || true
    case "${__ans:-}" in
      "") printf -v "$__var" '%s' "$__def"; return ;;
      y|Y|yes|YES|on) printf -v "$__var" '%s' on; return ;;
      n|N|no|NO|off) printf -v "$__var" '%s' off; return ;;
      *) say "  Please answer y or n." ;;
    esac
  done
}

ask_choice() { # ask_choice VAR "Question" default opt1 opt2 ...
  local __var="$1" __q="$2" __def="$3" __ans=""; shift 3
  if [ "$YES" = 1 ]; then printf -v "$__var" '%s' "$__def"; return; fi
  while :; do
    printf '  %s (%s) %s[%s]%s: ' "$__q" "$(IFS=/; printf '%s' "$*")" "$D" "$__def" "$N"
    IFS= read -r __ans < "$TTY" || true
    __ans="${__ans:-$__def}"
    for o in "$@"; do [ "$o" = "$__ans" ] && { printf -v "$__var" '%s' "$__ans"; return; }; done
    say "  Pick one of: $*"
  done
}

have() { command -v "$1" >/dev/null 2>&1; }
SUDO=""
if [ "$(id -u)" != 0 ]; then have sudo && SUDO="sudo"; fi
run() { if [ "$DRY" = 1 ]; then printf '  %s[dry-run]%s %s\n' "$D" "$N" "$*"; else "$@"; fi; }

compose() {
  if docker compose version >/dev/null 2>&1; then $SUDO docker compose "$@"
  elif have docker-compose; then $SUDO docker-compose "$@"
  else die "Docker Compose is not available"; fi
}

# ---------- locate the checkout ----------
SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; fi
IN_CHECKOUT=0
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/docker-compose.yml" ] && [ -d "$SCRIPT_DIR/apps/server" ]; then IN_CHECKOUT=1; fi
if [ -z "$INSTALL_DIR" ]; then
  if [ "$IN_CHECKOUT" = 1 ]; then INSTALL_DIR="$SCRIPT_DIR"; else INSTALL_DIR="/opt/arnexbrain"; fi
fi

# ---------- status / update ----------
if [ "$ACTION" = status ]; then
  [ -f "$INSTALL_DIR/docker-compose.yml" ] || die "no install found in $INSTALL_DIR (use --dir)"
  cd "$INSTALL_DIR"
  compose ps
  P="$(sed -n 's/^ARNEX_HOST_PORT=//p' .env 2>/dev/null | tail -n1)"; P="${P:-8787}"
  if curl -fsS --max-time 5 "http://127.0.0.1:$P/healthz" >/dev/null 2>&1; then ok "healthy on port $P"; else warn "not answering on http://127.0.0.1:$P/healthz"; fi
  exit 0
fi

if [ "$ACTION" = update ]; then
  [ -f "$INSTALL_DIR/.env" ] || die "no install found in $INSTALL_DIR (use --dir)"
  cd "$INSTALL_DIR"
  step "Updating $INSTALL_DIR"
  [ -d .git ] && run $SUDO git pull --ff-only
  PROFILE=()
  grep -q '^ARNEX_TLS=on' .env && PROFILE=(--profile tls)
  run compose "${PROFILE[@]}" up -d --build
  ok "updated"
  exit 0
fi

# ---------- backups / restore ----------
if [ "$ACTION" = backups ] || [ "$ACTION" = restore ]; then
  [ -f "$INSTALL_DIR/.env" ] || die "no install found in $INSTALL_DIR (use --dir)"
  cd "$INSTALL_DIR"
  # A one-off container of the same image with the same .env and volumes; -T: no terminal needed
  restore_cli() { compose run --rm --no-deps -T arnexbrain node apps/server/dist/cli/restore.js "$@"; }
  if [ "$ACTION" = backups ]; then restore_cli --list; exit 0; fi

  step "Restoring a backup into $INSTALL_DIR"
  RARGS=()
  [ -n "$RESTORE_FILE" ] && RARGS+=(--file "$RESTORE_FILE")
  restore_cli --check "${RARGS[@]}" || die "the backup could not be read (after an old install, run --update first)"
  [ "$OVERWRITE" = 1 ] && RARGS+=(--overwrite)
  if [ "$OVERWRITE" = 1 ]; then warn "rows that already exist will be overwritten with the version in the backup"
  else say "  Rows that already exist are kept; only missing ones are added."; fi
  GO="on"
  if [ "$YES" = 0 ]; then
    [ -n "$TTY" ] || die "no terminal to ask on; run with --yes to restore without a question"
    ask_onoff GO "Stop the server and restore this backup?" off
  fi
  [ "$GO" = on ] || { say "  Nothing was changed."; exit 0; }
  PROFILE=()
  grep -q '^ARNEX_TLS=on' .env && PROFILE=(--profile tls)
  # The server keeps the file store in memory: it has to be down while the store is rewritten
  run compose stop arnexbrain
  RC=0
  run restore_cli --yes "${RARGS[@]}" || RC=$?
  run compose "${PROFILE[@]}" up -d
  [ "$RC" = 0 ] || die "the restore failed (exit $RC); the server was started again with the data it had"
  ok "restored; the server is starting"
  exit 0
fi

# ---------- 1. host ----------
step "Checking this host"
OS_NAME="$(uname -s)"
ARCH="$(uname -m)"
[ "$OS_NAME" = Linux ] || warn "this installer targets Linux servers; on $OS_NAME only --dry-run is reliable"
DISTRO="unknown"
if [ -r /etc/os-release ]; then DISTRO="$(. /etc/os-release && printf '%s %s' "${NAME:-}" "${VERSION_ID:-}")"; fi
case "$ARCH" in x86_64|amd64|aarch64|arm64) ;; *) warn "untested CPU architecture: $ARCH" ;; esac

RAM_MB=0; SWAP_MB=0
if [ -r /proc/meminfo ]; then
  RAM_MB=$(( $(awk '/^MemTotal:/ {print $2}' /proc/meminfo) / 1024 ))
  SWAP_MB=$(( $(awk '/^SwapTotal:/ {print $2}' /proc/meminfo) / 1024 ))
fi
CPUS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)"
DISK_PARENT="$INSTALL_DIR"; while [ ! -d "$DISK_PARENT" ]; do DISK_PARENT="$(dirname "$DISK_PARENT")"; done
DISK_MB="$(df -Pm "$DISK_PARENT" 2>/dev/null | awk 'NR==2 {print $4}')"; DISK_MB="${DISK_MB:-0}"

say "  System   $DISTRO ($ARCH)"
say "  Memory   ${RAM_MB} MB RAM, ${SWAP_MB} MB swap"
say "  CPU      ${CPUS} core(s)"
say "  Disk     $(( DISK_MB / 1024 )) GB free at $DISK_PARENT"

[ "$RAM_MB" -gt 0 ] && [ "$RAM_MB" -lt 900 ] && warn "less than 1 GB RAM: the build is likely to run out of memory even with swap"
[ "$DISK_MB" -gt 0 ] && [ "$DISK_MB" -lt 5000 ] && warn "less than 5 GB free disk: the image build needs about 4 GB"

# ---------- 2. recommendations ----------
# Semantic search: bge-m3 needs roughly 1.5 GB of RAM next to the server, e5-small about 400 MB.
if   [ "$RAM_MB" -ge 3500 ]; then REC_SEMANTIC="full"
elif [ "$RAM_MB" -ge 1700 ]; then REC_SEMANTIC="small"
else REC_SEMANTIC="off"; fi
# Codex CLI adds about 400 MB to the image and image processing needs headroom.
if [ "$RAM_MB" -ge 1700 ] && [ "$DISK_MB" -ge 7000 ]; then REC_IMAGES="on"; else REC_IMAGES="off"; fi
if [ "$RAM_MB" -lt 3000 ] && [ "$SWAP_MB" -lt 1000 ]; then REC_SWAP="on"; else REC_SWAP="off"; fi

# ---------- 3. choices ----------
step "Components"
if [ -z "$SEMANTIC" ] || [ "$SEMANTIC" = auto ]; then
  say "  Semantic search runs a local embedding model: full = bge-m3 (best, ~1.5 GB RAM),"
  say "  small = e5-small (~400 MB RAM), off = keyword search only. Recommended here: $REC_SEMANTIC"
  if [ "$SEMANTIC" = auto ]; then SEMANTIC="$REC_SEMANTIC"; else ask_choice SEMANTIC "Semantic search" "$REC_SEMANTIC" full small off; fi
fi
if [ -z "$IMAGES" ]; then
  say "  Image generation uses the Codex CLI with your own ChatGPT subscription; the same login"
  say "  can also power the brain instead of an API key. Recommended here: $REC_IMAGES"
  ask_onoff IMAGES "Install image generation and the ChatGPT provider" "$REC_IMAGES"
fi
[ -z "$WEB" ] && ask_onoff WEB "Web reading skill (fetch a public page as text)" on
[ -z "$ROUTER" ] && ask_onoff ROUTER "Tool router (brain_route: finds the right tool for a request)" on
[ -z "$API_EDITOR" ] && ask_onoff API_EDITOR "Panel editor for adding your own HTTP API skills" on

step "Storage"
if [ -z "$STORE" ]; then
  say "  file = a JSON store in a Docker volume (nothing else to run). appwrite = an Appwrite"
  say "  project you already have (endpoint and API key needed)."
  ask_choice STORE "Storage backend" file file appwrite
fi
if [ "$STORE" = appwrite ]; then
  [ -z "$APPWRITE_ENDPOINT" ] && ask APPWRITE_ENDPOINT "Appwrite endpoint (https://…/v1)" ""
  [ -z "$APPWRITE_ENDPOINT" ] && die "Appwrite storage needs --appwrite-endpoint"
  [ "$YES" = 0 ] && ask APPWRITE_PROJECT "Appwrite project id" "$APPWRITE_PROJECT"
  [ -z "$APPWRITE_API_KEY" ] && ask_secret APPWRITE_API_KEY "Appwrite API key (input hidden)"
  [ -z "$APPWRITE_API_KEY" ] && die "Appwrite storage needs --appwrite-key"
fi

step "Address"
if [ -z "$DOMAIN" ] && [ "$NO_DOMAIN" = 0 ]; then
  say "  With a domain the installer adds Caddy and gets a Let's Encrypt certificate. The domain"
  say "  must already point at this server and ports 80/443 must be open. Remote MCP clients"
  say "  (claude.ai, ChatGPT) require HTTPS. Leave empty to serve plain HTTP on port $PORT."
  ask DOMAIN "Domain" ""
fi
DOMAIN="$(printf '%s' "$DOMAIN" | sed -e 's#^https\{0,1\}://##' -e 's#/.*$##' | tr 'A-Z' 'a-z')"
if [ -n "$DOMAIN" ]; then
  printf '%s' "$DOMAIN" | grep -Eq '^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$' || die "'$DOMAIN' does not look like a domain name"
  TLS="on"; PUBLIC_URL="https://$DOMAIN"; BIND="127.0.0.1"
else
  TLS="off"
  HOST_IP="$( (hostname -I 2>/dev/null || true) | awk '{print $1}')"; HOST_IP="${HOST_IP:-127.0.0.1}"
  PUBLIC_URL="http://$HOST_IP:$PORT"; BIND="0.0.0.0"
fi

step "Panel admin"
GENERATED_PASSWORD=0
if [ "$STORE" = file ]; then
  [ -z "$EMAIL" ] && ask EMAIL "Admin e-mail" "admin@${DOMAIN:-example.com}"
  printf '%s' "$EMAIL" | grep -Eq '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' || die "'$EMAIL' is not an e-mail address"
  [ -z "$PASSWORD" ] && ask_secret PASSWORD "Admin password (empty = generate one, input hidden)"
  if [ -z "$PASSWORD" ]; then PASSWORD="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 20 || true)"; GENERATED_PASSWORD=1; fi
  [ "${#PASSWORD}" -lt 10 ] && die "the admin password must be at least 10 characters"
else
  say "  Sign in with an account of the Appwrite project."
  [ -z "$EMAIL" ] && ask EMAIL "Appwrite account e-mail allowed into the panel (empty = every account)" ""
fi

step "About you"
say "  The brain writes facts in the third person (\"Alex prefers …\"). A first name reads better"
say "  than the default \"the user\". Day boundaries in date questions use your UTC offset."
[ -z "$OWNER_NAME" ] && ask OWNER_NAME "Your first name" "the user"
OWNER_NAME="$(printf '%s' "$OWNER_NAME" | tr -d '\r\n"' | cut -c1-40)"
[ -z "$OWNER_NAME" ] && OWNER_NAME="the user"
if [ -z "$UTC_OFFSET" ]; then
  Z="$(date +%z 2>/dev/null || echo +0000)"   # +0530 → 5.5
  HOST_OFFSET="$(awk -v z="$Z" 'BEGIN { s = (substr(z,1,1) == "-") ? -1 : 1; h = substr(z,2,2) + 0; m = substr(z,4,2) + 0; printf "%g", s * (h + m / 60) }')"
  ask UTC_OFFSET "UTC offset in hours" "$HOST_OFFSET"
fi
printf '%s' "$UTC_OFFSET" | grep -Eq '^[+-]?[0-9]{1,2}(\.[0-9]+)?$' || die "--utc-offset must be a number of hours such as 3, -5 or 5.5"

if [ -z "$SWAP" ]; then
  if [ "$REC_SWAP" = on ] && [ "$(id -u)" = 0 -o -n "$SUDO" ]; then
    step "Memory"
    say "  The image build needs about 2 GB of memory; this host has ${RAM_MB} MB RAM and ${SWAP_MB} MB swap."
    ask_onoff SWAP "Create a 2 GB swap file (/swapfile)" on
  else SWAP="off"; fi
fi

# ---------- 4. derived settings ----------
case "$SEMANTIC" in
  full)  ENV_SEMANTIC="on";  EMBED_MODEL="bge-m3";   BUILD_MODELS="Xenova/bge-m3 Xenova/multilingual-e5-small" ;;
  small) ENV_SEMANTIC="on";  EMBED_MODEL="e5-small"; BUILD_MODELS="Xenova/multilingual-e5-small" ;;
  off)   ENV_SEMANTIC="off"; EMBED_MODEL="e5-small"; BUILD_MODELS="" ;;
esac
DISABLED=""
[ "$IMAGES" = off ] && DISABLED="${DISABLED:+$DISABLED,}image"
[ "$WEB" = off ] && DISABLED="${DISABLED:+$DISABLED,}web"
[ "$ROUTER" = off ] && DISABLED="${DISABLED:+$DISABLED,}router"
[ "$IMAGES" = on ] && BUILD_CODEX=1 || BUILD_CODEX=0
# Heap: half of the RAM, between 512 MB and 3 GB. Guard: heavy jobs wait below a tenth of the RAM.
HEAP_MB=$(( RAM_MB / 2 )); [ "$HEAP_MB" -lt 512 ] && HEAP_MB=512; [ "$HEAP_MB" -gt 3072 ] && HEAP_MB=3072
GUARD_MB=$(( RAM_MB / 10 )); [ "$GUARD_MB" -lt 256 ] && GUARD_MB=256; [ "$GUARD_MB" -gt 1536 ] && GUARD_MB=1536

step "Plan"
say "  Directory        $INSTALL_DIR"
say "  Address          $PUBLIC_URL$([ "$TLS" = on ] && printf ' (Caddy + Let'"'"'s Encrypt)')"
say "  Storage          $STORE"
say "  Semantic search  $SEMANTIC"
say "  Image generation $IMAGES"
say "  Web reading      $WEB"
say "  Tool router      $ROUTER"
say "  API editor       $API_EDITOR"
say "  Swap file        $SWAP"
say "  Owner name       $OWNER_NAME (UTC offset $UTC_OFFSET)"
if [ "$YES" = 0 ] && [ "$DRY" = 0 ]; then
  ask_onoff GO "Install with these settings" on
  [ "$GO" = on ] || die "cancelled"
fi

# ---------- 5. .env ----------
ENV_FILE="$INSTALL_DIR/.env"
MASTER_KEY=""
# A re-run must keep the master key: it decrypts everything already stored.
if [ -f "$ENV_FILE" ]; then MASTER_KEY="$(sed -n 's/^ARNEX_MASTER_KEY=//p' "$ENV_FILE" | tail -n1)"; fi
if [ -z "$MASTER_KEY" ]; then
  if have openssl; then MASTER_KEY="$(openssl rand -base64 48 | tr -d '\n=+/' | head -c 56)"
  else MASTER_KEY="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 56 || true)"; fi
fi
[ "${#MASTER_KEY}" -ge 32 ] || die "could not generate a master key"

render_env() {
  cat <<EOF
# Written by install.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ). Re-running the installer keeps ARNEX_MASTER_KEY.
PUBLIC_URL=$PUBLIC_URL
ARNEX_MASTER_KEY=$1

ARNEX_STORE=$STORE
EOF
  if [ "$STORE" = file ]; then
    printf 'ARNEX_LOCAL_ADMIN_EMAIL=%s\nARNEX_LOCAL_ADMIN_PASSWORD=%s\n' "$EMAIL" "$2"
  else
    printf 'APPWRITE_ENDPOINT=%s\nAPPWRITE_PROJECT=%s\nAPPWRITE_API_KEY=%s\nAPPWRITE_DATABASE=arnexbrain\nARNEX_ALLOWED_EMAILS=%s\n' "$APPWRITE_ENDPOINT" "$APPWRITE_PROJECT" "$3" "$EMAIL"
  fi
  cat <<EOF

ARNEX_SEMANTIC=$ENV_SEMANTIC
ARNEX_EMBED_MODEL=$EMBED_MODEL
ARNEX_DISABLED_SKILLS=$DISABLED
ARNEX_API_EDITOR=$API_EDITOR
ARNEX_OWN_DOMAINS=$DOMAIN
ARNEX_OWNER_NAME=$OWNER_NAME
ARNEX_UTC_OFFSET=$UTC_OFFSET

ARNEX_BUILD_EMBED_MODELS=$BUILD_MODELS
ARNEX_BUILD_CODEX=$BUILD_CODEX
ARNEX_HEAP_MB=$HEAP_MB
ARNEX_GUARD_MIN_MEM_MB=$GUARD_MB

ARNEX_TLS=$TLS
ARNEX_DOMAIN=${DOMAIN:-localhost}
ARNEX_BIND=$BIND
ARNEX_HOST_PORT=$PORT
EOF
}

if [ "$DRY" = 1 ]; then
  step "Dry run: .env that would be written to $ENV_FILE"
  render_env "<generated, 56 characters>" "<hidden>" "<hidden>" | sed 's/^/  /'
  step "Dry run: commands that would run"
  have docker || say "  install Docker (https://get.docker.com)"
  [ "$IN_CHECKOUT" = 1 ] || say "  git clone --depth 1 -b $BRANCH $REPO_URL $INSTALL_DIR"
  [ "$SWAP" = on ] && say "  create and enable /swapfile (2 GB)"
  say "  docker compose$([ "$TLS" = on ] && printf ' --profile tls') up -d --build"
  say "  wait for http://127.0.0.1:$PORT/healthz"
  exit 0
fi

# ---------- 6. dependencies ----------
step "Dependencies"
[ "$(id -u)" = 0 ] || [ -n "$SUDO" ] || die "run as root or install sudo"
PKG=""
if have apt-get; then PKG="apt-get"; elif have dnf; then PKG="dnf"; elif have yum; then PKG="yum"; fi
need_pkg() { # need_pkg command package
  have "$1" && return 0
  [ -n "$PKG" ] || die "'$1' is missing and no supported package manager was found; install it and run again"
  say "  installing $2"
  if [ "$PKG" = apt-get ]; then $SUDO env DEBIAN_FRONTEND=noninteractive apt-get update -qq && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$2" >/dev/null
  else $SUDO "$PKG" install -y -q "$2" >/dev/null; fi
}
need_pkg curl curl
need_pkg git git
need_pkg openssl openssl
if ! have docker; then
  say "  installing Docker (get.docker.com)"
  curl -fsSL https://get.docker.com | $SUDO sh >/dev/null
  $SUDO systemctl enable --now docker >/dev/null 2>&1 || true
fi
docker compose version >/dev/null 2>&1 || have docker-compose || die "Docker is installed but the Compose plugin is missing (install docker-compose-plugin)"
ok "docker $($SUDO docker version --format '{{.Server.Version}}' 2>/dev/null || echo '?')"

if [ "$SWAP" = on ] && [ ! -e /swapfile ]; then
  step "Swap"
  $SUDO fallocate -l 2G /swapfile 2>/dev/null || $SUDO dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  $SUDO chmod 600 /swapfile
  $SUDO mkswap /swapfile >/dev/null
  $SUDO swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab 2>/dev/null || printf '/swapfile none swap sw 0 0\n' | $SUDO tee -a /etc/fstab >/dev/null
  ok "2 GB swap file enabled"
fi

# ---------- 7. source ----------
step "Source"
if [ "$IN_CHECKOUT" = 1 ] && [ "$INSTALL_DIR" = "$SCRIPT_DIR" ]; then
  ok "using this checkout: $INSTALL_DIR"
elif [ -d "$INSTALL_DIR/.git" ]; then
  $SUDO git -C "$INSTALL_DIR" pull --ff-only
  ok "updated $INSTALL_DIR"
else
  $SUDO mkdir -p "$(dirname "$INSTALL_DIR")"
  $SUDO git clone --depth 1 -b "$BRANCH" "$REPO_URL" "$INSTALL_DIR"
  ok "cloned into $INSTALL_DIR"
fi
cd "$INSTALL_DIR"

step "Configuration"
if [ -f "$ENV_FILE" ]; then
  BACKUP="$ENV_FILE.bak-$(date +%Y%m%d%H%M%S)"
  $SUDO cp -p "$ENV_FILE" "$BACKUP"
  ok "previous .env saved as $(basename "$BACKUP")"
fi
TMP_ENV="$(mktemp)"
render_env "$MASTER_KEY" "$PASSWORD" "$APPWRITE_API_KEY" > "$TMP_ENV"
$SUDO install -m 600 "$TMP_ENV" "$ENV_FILE"
rm -f "$TMP_ENV"
ok ".env written (mode 600)"

# ---------- 8. start ----------
step "Building and starting (the first build takes several minutes)"
PROFILE=()
[ "$TLS" = on ] && PROFILE=(--profile tls)
compose "${PROFILE[@]}" up -d --build

step "Waiting for the server"
HEALTHY=0
for _ in $(seq 1 90); do
  if curl -fsS --max-time 3 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then HEALTHY=1; break; fi
  sleep 2
done
if [ "$HEALTHY" = 1 ]; then ok "server is up"; else warn "no answer yet on http://127.0.0.1:$PORT/healthz; check: docker compose logs -f arnexbrain"; fi

# ---------- 9. summary ----------
step "Done"
say "  Panel         $PUBLIC_URL"
say "  MCP endpoint  $PUBLIC_URL/mcp"
if [ "$STORE" = file ]; then
  say "  Sign in       $EMAIL"
  if [ "$GENERATED_PASSWORD" = 1 ]; then say "  Password      $PASSWORD   ${D}(generated; also in $ENV_FILE)${N}"; fi
fi
say ""
say "  Next steps"
say "   1. Open the panel and sign in."
say "   2. Settings → Second brain: choose how the brain thinks (an OpenAI-compatible API key kept in"
say "      the Vault, or your ChatGPT login$([ "$IMAGES" = off ] && printf ' if you install the image component'))."
say "   3. Add $PUBLIC_URL/mcp as a custom connector in your AI client and approve the consent screen."
[ "$TLS" = off ] && say "" && warn "plain HTTP: fine for a private network or a tunnel; remote MCP clients need HTTPS (re-run with --domain)."
say ""
say "  Update later: $INSTALL_DIR/install.sh --update     Status: $INSTALL_DIR/install.sh --status"
say "  Backups: $INSTALL_DIR/install.sh --backups     Restore one: $INSTALL_DIR/install.sh --restore"
