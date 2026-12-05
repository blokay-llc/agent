#!/bin/sh
# Blokay agent installer (Linux + systemd). Source: https://github.com/blokay-llc/agent
#
#   curl -fsSL https://github.com/blokay-llc/agent/releases/latest/download/install.sh -o install.sh
#   less install.sh                       # read it first
#   sudo sh install.sh --token bkit_… --datasource 123
#
# What it does (and nothing else):
#   1. Downloads the release for this CPU from GitHub and verifies its SHA-256 and its build provenance attestation
#      (with `gh` if a recent one is installed; otherwise it checks that GitHub lists one for that exact file).
#   2. Installs it under /opt/blokay-agent and /usr/local/bin/blokay-agent.
#   3. Creates the system user `blokay-agent` (no shell, no login), /etc/blokay-agent, /var/lib/blokay-agent and
#      /var/log/blokay-agent.
#   4. Writes /etc/blokay-agent/agent.yaml and agent.env only if they do not exist (never overwrites them).
#   5. Registers the agent with the one-time token and starts the systemd service `blokay-agent`.
# It never opens a port and never asks for the database password (put it in /etc/blokay-agent/agent.env yourself).
# Running it again upgrades the agent and keeps the configuration and identity.
set -eu

REPO="blokay-llc/agent"
URL="https://app.blokay.com"
TOKEN="${BLOKAY_INSTALL_TOKEN:-}"
DATASOURCE=""
DATABASE=""
NAME=""
VERSION="latest"
START=1

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mwarning:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<USAGE
Usage: sudo sh install.sh [--token bkit_…] [options]
       (or pass the token as BLOKAY_INSTALL_TOKEN in the environment)

  --token <token>        One-time install token from Blokay (Datasource → My own infrastructure). Not needed to upgrade.
  --datasource <id>      Datasource id to add to a new agent.yaml.
  --database <url>       Its connection URL without password, e.g. postgres://blokay_ro@10.0.0.5:5432/app
  --name <name>          How this agent shows up in Blokay (default: hostname).
  --url <url>            Blokay API (default: $URL).
  --version <vX.Y.Z>     Release to install (default: latest).
  --no-start             Install and register, but do not start the service.
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --token) TOKEN="${2:-}"; shift 2 ;;
    --token=*) TOKEN="${1#*=}"; shift ;;
    --datasource) DATASOURCE="${2:-}"; shift 2 ;;
    --datasource=*) DATASOURCE="${1#*=}"; shift ;;
    --database) DATABASE="${2:-}"; shift 2 ;;
    --database=*) DATABASE="${1#*=}"; shift ;;
    --name) NAME="${2:-}"; shift 2 ;;
    --name=*) NAME="${1#*=}"; shift ;;
    --url) URL="${2:-}"; shift 2 ;;
    --url=*) URL="${1#*=}"; shift ;;
    --version) VERSION="${2:-}"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --no-start) START=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown option: $1" ;;
  esac
done

# --- Checks -----------------------------------------------------------------------------------------------------
[ "$(uname -s)" = "Linux" ] || die "the Blokay agent runs on Linux (this is $(uname -s))"
[ "$(id -u)" -eq 0 ] || die "run as root: sudo sh install.sh …"
if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then die "systemd is required"; fi
case "$(uname -m)" in
  x86_64|amd64) ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) die "unsupported CPU $(uname -m) (x86_64 and aarch64 are supported)" ;;
esac
case "$URL" in https://*) ;; *) die "--url must start with https://" ;; esac
[ -z "$DATASOURCE" ] || echo "$DATASOURCE" | grep -Eq '^[0-9]+$' || die "--datasource must be the numeric id shown in Blokay"
case "$DATABASE" in *://*:*@*) die "do not put the password in --database; set it in /etc/blokay-agent/agent.env" ;; esac
if command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | head -1 | grep -qi musl; then
  die "musl-based systems (Alpine) are not supported yet; use a glibc distribution"
fi
if command -v curl >/dev/null 2>&1; then
  fetch() { curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "$2" "$1"; }
  # Prints the HTTP status (000 when the server could not be reached) and saves the body.
  http_status() { curl -sSL --proto '=https' --tlsv1.2 -o "$2" -w '%{http_code}' "$1" 2>/dev/null || true; }
elif command -v wget >/dev/null 2>&1; then
  fetch() { wget -q --https-only -O "$2" "$1"; }
  http_status() { wget -q -S --https-only -O "$2" "$1" 2>&1 | awk '/^  HTTP\//{c=$2} END{print c ? c : "000"}'; }
else
  die "curl or wget is required"
fi
command -v sha256sum >/dev/null 2>&1 || die "sha256sum is required (coreutils)"
command -v tar >/dev/null 2>&1 || die "tar is required"

# --- Download and verify ----------------------------------------------------------------------------------------
ASSET="blokay-agent-linux-$ARCH.tar.gz"
if [ "$VERSION" = "latest" ]; then
  BASE="https://github.com/$REPO/releases/latest/download"
else
  BASE="https://github.com/$REPO/releases/download/$VERSION"
fi
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT INT TERM
say "Downloading $ASSET ($VERSION)"
fetch "$BASE/$ASSET" "$TMP/$ASSET" || die "could not download $BASE/$ASSET"
fetch "$BASE/SHA256SUMS" "$TMP/SHA256SUMS" || die "could not download SHA256SUMS"
(cd "$TMP" && grep " $ASSET\$" SHA256SUMS | sha256sum -c - >/dev/null) || die "checksum mismatch for $ASSET: refusing to install"
say "Checksum OK"
# Build provenance. Best: a recent `gh` verifies the signed attestation. Otherwise GitHub's API must at least list an
# attestation for this exact file (an attacker who swaps the download cannot add one to this repository).
DIGEST="$(sha256sum "$TMP/$ASSET" | cut -d' ' -f1)"
if command -v gh >/dev/null 2>&1 && gh attestation verify "$TMP/$ASSET" --repo "$REPO" >/dev/null 2>&1; then
  say "Build provenance verified (GitHub attestation)"
else
  STATUS="$(http_status "https://api.github.com/repos/$REPO/attestations/sha256:$DIGEST" "$TMP/attestations.json")"
  case "$STATUS" in
    200)
      grep -q '"bundle"' "$TMP/attestations.json" || die "no build attestation exists for $ASSET in $REPO: refusing to install"
      warn "GitHub lists a build attestation for this exact file, but it was not verified locally (install a recent gh and log in to verify it)" ;;
    404) die "no build attestation exists for $ASSET in $REPO: refusing to install" ;;
    *) warn "could not check the build attestation on api.github.com (HTTP $STATUS): only the checksum was verified" ;;
  esac
fi

tar -xzf "$TMP/$ASSET" -C "$TMP"
SRC="$TMP/blokay-agent"
if [ ! -x "$SRC/bin/node" ] || [ ! -f "$SRC/app/dist/agent/main.js" ]; then die "unexpected archive layout"; fi
INSTALLED_VERSION="$(cat "$SRC/VERSION")"
# Used in paths that get deleted: accept only a semver version.
printf '%s' "$INSTALLED_VERSION" | grep -Eq '^v?[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$' || die "unexpected VERSION in the archive"

# --- Install ----------------------------------------------------------------------------------------------------
say "Installing blokay-agent $INSTALLED_VERSION"
mkdir -p /opt/blokay-agent
rm -rf "/opt/blokay-agent/$INSTALLED_VERSION"
cp -R "$SRC" "/opt/blokay-agent/$INSTALLED_VERSION"
chown -R root:root "/opt/blokay-agent/$INSTALLED_VERSION"
chmod -R go-w "/opt/blokay-agent/$INSTALLED_VERSION"
ln -sfn "/opt/blokay-agent/$INSTALLED_VERSION" /opt/blokay-agent/current
cat > /usr/local/bin/blokay-agent <<'WRAPPER'
#!/bin/sh
export BLOKAY_AGENT_VERSION="$(cat /opt/blokay-agent/current/VERSION)"
exec /opt/blokay-agent/current/bin/node /opt/blokay-agent/current/app/dist/agent/main.js "$@"
WRAPPER
chmod 755 /usr/local/bin/blokay-agent

if ! id blokay-agent >/dev/null 2>&1; then
  NOLOGIN="$(command -v nologin || echo /usr/sbin/nologin)"
  useradd --system --no-create-home --home-dir /var/lib/blokay-agent --shell "$NOLOGIN" --user-group blokay-agent
fi
install -d -m 750 -o root -g blokay-agent /etc/blokay-agent
install -d -m 700 -o blokay-agent -g blokay-agent /var/lib/blokay-agent
install -d -m 750 -o blokay-agent -g blokay-agent /var/log/blokay-agent

if [ ! -f /etc/blokay-agent/agent.yaml ]; then
  {
    echo "# Blokay agent configuration. Reference: https://github.com/$REPO/blob/main/agent.example.yaml"
    echo "# After editing: sudo systemctl reload blokay-agent"
    [ -n "$NAME" ] && echo "name: $NAME"
    [ "$URL" != "https://app.blokay.com" ] && echo "server: $URL"
    echo "defaults:"
    echo "  allow:"
    echo "    operations: [select]"
    echo "    direct_sql: true"
    echo "  limits:"
    echo "    max_rows: 50000"
    echo "    timeout_seconds: 60"
    echo "connections:"
    if [ -n "$DATASOURCE" ] && [ -n "$DATABASE" ]; then
      echo "  - datasource: $DATASOURCE"
      echo "    database: $DATABASE"
    elif [ -n "$DATASOURCE" ]; then
      echo "  # - datasource: $DATASOURCE"
      echo "  #   database: postgres://blokay_ro@HOST:5432/DBNAME"
    else
      echo "  # - datasource: 123"
      echo "  #   database: postgres://blokay_ro@HOST:5432/DBNAME"
    fi
    echo "log:"
    echo "  file: /var/log/blokay-agent/executions.log"
  } > /etc/blokay-agent/agent.yaml
  chown root:blokay-agent /etc/blokay-agent/agent.yaml
  chmod 640 /etc/blokay-agent/agent.yaml
  say "Wrote /etc/blokay-agent/agent.yaml"
fi
if [ ! -f /etc/blokay-agent/agent.env ]; then
  {
    echo "# Database passwords for blokay-agent (one per datasource). Only root and blokay-agent can read this file."
    if [ -n "$DATASOURCE" ]; then echo "# BLOKAY_DS_${DATASOURCE}_PASSWORD="; else echo "# BLOKAY_DS_123_PASSWORD="; fi
  } > /etc/blokay-agent/agent.env
  chown root:blokay-agent /etc/blokay-agent/agent.env
  chmod 640 /etc/blokay-agent/agent.env
fi

install -m 644 "$SRC/blokay-agent.service" /etc/systemd/system/blokay-agent.service
systemctl daemon-reload

# --- Register ---------------------------------------------------------------------------------------------------
as_agent() {
  # Arguments stay arguments (never inside a string a shell interprets).
  # shellcheck disable=SC2016
  if command -v runuser >/dev/null 2>&1; then runuser -u blokay-agent -- "$@"; else su -s /bin/sh blokay-agent -c 'exec "$0" "$@"' "$@"; fi
}
if [ -f /var/lib/blokay-agent/identity.json ]; then
  say "Already registered; keeping the identity (upgrade)"
elif [ -n "$TOKEN" ]; then
  say "Registering with Blokay"
  # The token goes through the environment, not the command line (any local user can read /proc/*/cmdline).
  export BLOKAY_INSTALL_TOKEN="$TOKEN"
  if [ -n "$NAME" ]; then
    as_agent /usr/local/bin/blokay-agent register --url "$URL" --name "$NAME"
  else
    as_agent /usr/local/bin/blokay-agent register --url "$URL"
  fi
  unset BLOKAY_INSTALL_TOKEN
else
  warn "no --token given: register later with  sudo -u blokay-agent blokay-agent register --token <token>"
fi

# --- Start ------------------------------------------------------------------------------------------------------
if [ "$START" -eq 1 ] && [ -f /var/lib/blokay-agent/identity.json ]; then
  systemctl enable blokay-agent >/dev/null 2>&1
  systemctl restart blokay-agent
  say "Service started: systemctl status blokay-agent · journalctl -u blokay-agent -f"
fi

echo
say "Done. Next steps:"
if ! grep -Eq '^[[:space:]]*-[[:space:]]*datasource:' /etc/blokay-agent/agent.yaml; then
  echo "   1. Add the connection to /etc/blokay-agent/agent.yaml (datasource id + database URL, no password)."
fi
echo "   - Put the database password in /etc/blokay-agent/agent.env (BLOKAY_DS_<ID>_PASSWORD=…). Never paste it in a chat."
echo "   - Check:  sudo -u blokay-agent blokay-agent check-config"
echo "   - Apply:  sudo systemctl reload blokay-agent"
echo "   - Status: sudo -u blokay-agent blokay-agent status"
