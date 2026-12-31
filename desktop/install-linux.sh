#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "Unsupported architecture" >&2; exit 1 ;;
esac
exe="$root/dist/esp32-bench-linux-$arch/esp32-bench"
[[ -x "$exe" ]] || { echo "Build with npm run package first." >&2; exit 1; }
apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$apps"
cat > "$apps/esp32-bench.desktop" <<ENTRY
[Desktop Entry]
Type=Application
Name=ESP32 Bench
Comment=Simulate ESP32 circuits and firmware
Exec=/usr/bin/env "LAB_ROOT=$root" "$exe"
Icon=$root/desktop/bench.svg
Terminal=false
Categories=Development;Education;Electronics;
ENTRY
