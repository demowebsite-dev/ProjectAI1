#!/usr/bin/env bash
set -euo pipefail

echo "=== Pocket AGY Codespaces Setup (2-core / 8GB / 32GB) ==="

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_SRC="$SCRIPT_DIR/pocket-agy"
APP_DST="$HOME/.pocket-agy-app"
DATA_DIR="$HOME/.pocket-agy"

SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
  SUDO="sudo"
fi

# 1. Lean core packages (--no-install-recommends saves against the 15 GB-month free storage quota)
if command -v apt-get >/dev/null 2>&1; then
  echo "[1/5] Installing tmux, curl, git, python3, ffmpeg..."
  $SUDO apt-get update -y -qq
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
    tmux curl git python3 ffmpeg ca-certificates
  $SUDO apt-get clean
  $SUDO rm -rf /var/lib/apt/lists/*
fi

# 2. Verify Node.js 20+
if ! command -v node >/dev/null 2>&1; then
  echo "[2/5] Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | ${SUDO:-} bash -
  $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends nodejs
  $SUDO apt-get clean
  $SUDO rm -rf /var/lib/apt/lists/*
else
  echo "[2/5] Node.js found: $(node -v)"
fi

# 3. Official Antigravity CLI (agy)
if ! command -v agy >/dev/null 2>&1 && [ ! -x "$HOME/.local/bin/agy" ]; then
  echo "[3/5] Installing Antigravity CLI (agy)..."
  curl -fsSL https://antigravity.google/cli/install.sh | bash
else
  echo "[3/5] Antigravity CLI already installed."
fi
export PATH="$HOME/.local/bin:$PATH"
if ! grep -q '\.local/bin' "$HOME/.bashrc" 2>/dev/null; then
  echo 'export PATH="$HOME/.local/bin:$PATH"' >> "$HOME/.bashrc"
fi

# 4. Copy server files outside repo so node_modules never pollutes git
echo "[4/5] Installing Pocket AGY CS server into $APP_DST..."
mkdir -p "$APP_DST" "$DATA_DIR" "$REPO_ROOT/uploads"
if [ -d "$APP_SRC" ]; then
  cp -a "$APP_SRC/." "$APP_DST/"
elif [ -f "$REPO_ROOT/server.js" ]; then
  cp -a "$REPO_ROOT/server.js" "$REPO_ROOT/package.json" "$REPO_ROOT/lib" "$REPO_ROOT/public" "$APP_DST/"
  [ -f "$REPO_ROOT/package-lock.json" ] && cp -a "$REPO_ROOT/package-lock.json" "$APP_DST/"
else
  echo "ERROR: Could not find Pocket AGY server source in $APP_SRC"
  exit 1
fi

(
  cd "$APP_DST"
  npm install --omit=dev --no-audit --no-fund
)

# 5. Keep uploads/ ignored by git so large videos are never committed accidentally
GITIGNORE="$REPO_ROOT/.gitignore"
if [ -d "$REPO_ROOT/.git" ]; then
  touch "$GITIGNORE"
  if ! grep -qxF "uploads/" "$GITIGNORE" 2>/dev/null; then
    printf '\n# Pocket AGY uploaded media (avoid committing large videos)\nuploads/\n' >> "$GITIGNORE"
  fi
fi

echo "=== Setup complete! start.sh will launch Tailscale + Pocket AGY CS on every boot. ==="
