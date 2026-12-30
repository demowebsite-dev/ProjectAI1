#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_DST="$HOME/.pocket-agy-app"
DATA_DIR="$HOME/.pocket-agy"
LOG_FILE="$DATA_DIR/startup.log"
TOKEN_FILE="$DATA_DIR/access_token"
PORT="${PORT:-4500}"
WORKSPACE_ROOT="${CODESPACE_VSCODE_FOLDER:-$REPO_ROOT}"
TS_HOSTNAME="${TS_HOSTNAME:-pocket-codespace}"
TS_KEY="${TS_AUTH_KEY:-${TS_AUTHKEY:-}}"

mkdir -p "$DATA_DIR" "$WORKSPACE_ROOT/uploads"

log() {
  echo "[$(date -u +%Y-%m-%dT%H:%M:%SZ)] $*" | tee -a "$LOG_FILE"
}

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

# Ensure server files are installed (handles fresh container starts cleanly)
if [ ! -f "$APP_DST/server.js" ] || [ ! -d "$APP_DST/node_modules" ]; then
  log "Server missing in $APP_DST; running setup.sh first..."
  bash "$SCRIPT_DIR/setup.sh" >> "$LOG_FILE" 2>&1 || true
fi

# 1. Start Tailscale automatically (kernel TUN when available, userspace fallback otherwise)
TS_URL=""
if command -v tailscale >/dev/null 2>&1 && command -v tailscaled >/dev/null 2>&1; then
  if [ ! -S /var/run/tailscale/tailscaled.sock ]; then
    $SUDO mkdir -p /var/run/tailscale /var/lib/tailscale
    if [ -e /dev/net/tun ]; then
      log "Starting tailscaled (kernel TUN mode)..."
      nohup $SUDO tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock >> "$DATA_DIR/tailscaled.log" 2>&1 &
    else
      log "Starting tailscaled (userspace networking fallback)..."
      nohup $SUDO tailscaled --tun=userspace-networking --socks5-server=localhost:1055 --state=/var/lib/tailscale/tailscaled.state --socket=/var/run/tailscale/tailscaled.sock >> "$DATA_DIR/tailscaled.log" 2>&1 &
    fi
    for _ in $(seq 1 15); do
      [ -S /var/run/tailscale/tailscaled.sock ] && break
      sleep 0.5
    done
  fi

  TS_IP="$($SUDO tailscale ip -4 2>/dev/null | head -n1 || true)"
  if [ -z "$TS_IP" ] && [ -n "$TS_KEY" ]; then
    log "Connecting to Tailscale as hostname '$TS_HOSTNAME'..."
    if $SUDO tailscale up --authkey="$TS_KEY" --hostname="$TS_HOSTNAME" --accept-routes=false >> "$DATA_DIR/tailscaled.log" 2>&1; then
      sleep 1
      TS_IP="$($SUDO tailscale ip -4 2>/dev/null | head -n1 || true)"
    else
      log "WARN: tailscale up failed — check $DATA_DIR/tailscaled.log and TS_AUTH_KEY."
    fi
  elif [ -z "$TS_IP" ]; then
    log "INFO: TS_AUTH_KEY / TS_AUTHKEY secret not set; skipping automatic Tailscale login."
  fi

  if [ -n "$TS_IP" ]; then
    TS_URL="http://${TS_IP}:${PORT}"
    if [ "${TS_ENABLE_HTTPS:-0}" = "1" ]; then
      $SUDO tailscale serve --bg "$PORT" >> "$DATA_DIR/tailscaled.log" 2>&1 || log "WARN: tailscale serve failed (enable HTTPS certs in Tailscale admin)."
    fi
    log "Tailscale ready: $TS_URL (hostname: $TS_HOSTNAME)"
  fi
else
  log "INFO: Tailscale CLI not installed; falling back to local port $PORT."
fi

# 2. Resolve access token (prefer Codespaces Secret POCKET_ACCESS_TOKEN so rebuilds keep the same token)
if [ -n "${POCKET_ACCESS_TOKEN:-}" ]; then
  TOKEN="$POCKET_ACCESS_TOKEN"
  printf '%s\n' "$TOKEN" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
elif [ -f "$TOKEN_FILE" ]; then
  TOKEN="$(cat "$TOKEN_FILE" | tr -d '\r\n')"
else
  TOKEN="$(node -e "console.log(require('crypto').randomBytes(18).toString('base64url'))")"
  printf '%s\n' "$TOKEN" > "$TOKEN_FILE"
  chmod 600 "$TOKEN_FILE"
fi

# 3. Start Pocket AGY CS inside detached tmux session 'pocket-agy'
tmux kill-session -t pocket-agy 2>/dev/null || true
tmux new-session -d -s pocket-agy \
  "export PATH=\"\$HOME/.local/bin:\$PATH\"; export POCKET_TOKEN=$(printf '%q' "$TOKEN"); export PORT=$(printf '%q' "$PORT"); export HOST=0.0.0.0; export WORKSPACE_ROOT=$(printf '%q' "$WORKSPACE_ROOT"); export CODESPACES=true; export CODESPACE_NAME=$(printf '%q' "${CODESPACE_NAME:-}"); export GITHUB_REPOSITORY=$(printf '%q' "${GITHUB_REPOSITORY:-}"); cd $(printf '%q' "$APP_DST"); node server.js --mode=local"

sleep 1
if tmux has-session -t pocket-agy 2>/dev/null; then
  log "Pocket AGY CS running in tmux 'pocket-agy' on port $PORT (workspace: $WORKSPACE_ROOT)"
  [ -n "$TS_URL" ] && log "Connect Android APK to: $TS_URL"
  log "Token file: $TOKEN_FILE (length: ${#TOKEN})"
else
  log "ERROR: tmux session 'pocket-agy' exited unexpectedly."
  exit 1
fi
