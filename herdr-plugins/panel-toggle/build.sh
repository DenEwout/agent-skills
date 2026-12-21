#!/bin/sh
# Builds the native toggle. Each panel's manifest runs this when the plugin is installed. It never fails
# the install: without cargo (or when the build breaks) the panels keep toggling through Node.
cd "$(dirname "$0")" || exit 0
cargo=cargo
command -v cargo >/dev/null 2>&1 || {
  # herdr's server has the system PATH, where a cargo from rustup or mise is not found
  if [ -x "$HOME/.cargo/bin/cargo" ]; then cargo="$HOME/.cargo/bin/cargo"
  elif command -v mise >/dev/null 2>&1 && mise which cargo >/dev/null 2>&1; then cargo="mise exec -- cargo"
  else echo "panel-toggle: no cargo found, the panels toggle through Node (about 0.1 s slower)"; exit 0
  fi
}
$cargo build --release --locked 2>&1 || echo "panel-toggle: build failed, the panels toggle through Node"
exit 0
