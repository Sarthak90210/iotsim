#!/usr/bin/env bash
# Starts ESP32 lab on Linux and opens the Electron desktop app.
# Stopping this script (Ctrl-C) or closing the app window stops only the server it started.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./start.sh [PORT] [--no-browser]

Options:
  PORT          TCP port on 127.0.0.1 (default: $LAB_PORT or 8032)
  --no-browser  Start the server without opening a browser window
  -h, --help    Show this help message

Environment:
  LAB_ROOT      Bench root containing web/, roms/, projects/, arduino/ (default: repo root)
  LAB_PORT      Default port when no positional PORT argument is given
  LAB_VULKAN    Set to 0 to use Electron’s default graphics backend
EOF
}

SCRIPT_PATH="${BASH_SOURCE[0]}"
while [[ -L "$SCRIPT_PATH" ]]; do
  DIR="$(cd -P "$(dirname "$SCRIPT_PATH")" && pwd)"
  TARGET="$(readlink "$SCRIPT_PATH")"
  if [[ "$TARGET" == /* ]]; then
    SCRIPT_PATH="$TARGET"
  else
    SCRIPT_PATH="$DIR/$TARGET"
  fi
done
SCRIPT_DIR="$(cd -P "$(dirname "$SCRIPT_PATH")" && pwd)"
export LAB_ROOT="${LAB_ROOT:-$SCRIPT_DIR}"

NO_BROWSER=0
PORT_ARG=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-browser)
      NO_BROWSER=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
    *)
      if [[ -n "$PORT_ARG" ]]; then
        echo "Unexpected argument: $1" >&2
        usage >&2
        exit 1
      fi
      PORT_ARG="$1"
      ;;
  esac
  shift
done

PORT="${PORT_ARG:-${LAB_PORT:-8032}}"
if [[ ! "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "Invalid port: $PORT (expected 1-65535)" >&2
  exit 1
fi

cd "$SCRIPT_DIR"
export LAB_PORT="$PORT"
if (( NO_BROWSER )); then
  cargo build --locked --release --manifest-path lab/Cargo.toml --target-dir lab/target
  exec lab/target/release/lab "$PORT"
fi
if [[ ! -x node_modules/.bin/electron ]]; then npm ci --include=dev; fi
node desktop/build.cjs
exec node_modules/.bin/electron .
