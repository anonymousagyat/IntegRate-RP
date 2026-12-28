#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PC_DIR="$SCRIPT_DIR/pc-controller"

if ! command -v node >/dev/null 2>&1; then
    echo "======================================================="
    echo "[ERROR] Node.js is not installed!"
    echo "Install Node.js LTS on Ubuntu:"
    echo "  sudo apt update && sudo apt install -y nodejs npm"
    echo "======================================================="
    exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
    echo "======================================================="
    echo "[ERROR] npm is not installed!"
    echo "Install npm on Ubuntu: sudo apt install -y npm"
    echo "======================================================="
    exit 1
fi

cd "$PC_DIR"

if [ ! -d "node_modules" ]; then
    echo "======================================================="
    echo "[Integrate-RP] Installing required dependencies..."
    echo "======================================================="
    npm install
fi

USER_NO_BROWSER="${NO_BROWSER:-0}"
export NO_BROWSER=1
if [ "$USER_NO_BROWSER" != "1" ] && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && command -v xdg-open >/dev/null 2>&1; then
    (
        sleep 2
        xdg-open "http://localhost:2018" >/dev/null 2>&1 || true
    ) &
fi

exec node server.js "$@"
