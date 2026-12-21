#!/bin/sh
# Demo of the stacks panel on a pretend machine: six compose stacks served by a small fake docker in
# $STACKS_DEMO_DIR (default ~/.cache/stacks-demo). Every key works, s and d included, and they only ever
# change the pretend stacks: the demo never calls the real docker, so no real stack is stopped or removed.
#   sh demo.sh            the panel: inside the herdr TUI as a side panel (zoomed when the tab is narrow),
#                         in any other terminal right there
#   sh demo.sh here       the view in this terminal, also inside herdr (resize it to see it adapt)
#   sh demo.sh sizes      print the view at a few terminal sizes
#   sh demo.sh reset      put the six stacks back as they were (after you stopped or removed some)
#   sh demo.sh clean      close the demo panel, unlink the plugin if this script linked it, stop the fake
#                         docker, delete the demo folder
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
D="${STACKS_DEMO_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/stacks-demo}"
node -e 'process.exit(+process.versions.node.split(".")[0]>=24?0:1)' 2>/dev/null ||
  { echo "demo: needs node 24 or newer on PATH (found $(node --version 2>/dev/null || echo none))" >&2; exit 1; }

in_herdr() { [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; }
# the fake docker is ours when its pid file names a live `fake.ts serve` for this folder
ours() { [ -r "$D/docker.pid" ] && pid=$(cat "$D/docker.pid") && ps -o args= -p "$pid" 2>/dev/null | grep -qF "fake.ts serve $D"; }
setup() { mkdir -p "$D"; : > "$D/.stacks-demo"; node --no-warnings "$HERE/demo/setup.ts" "$D" "${HERDR_PANE_ID:-w1:p1}" >/dev/null; }
ensure() {
  [ -e "$D/containers.json" ] || setup
  if ! ours || [ ! -S "$D/docker.sock" ]; then
    nohup node --no-warnings "$HERE/demo/fake.ts" serve "$D" >/dev/null 2>&1 &
    i=0; until [ -S "$D/docker.sock" ] && [ -r "$D/docker.pid" ]; do i=$((i + 1)); [ $i -gt 50 ] && { echo "demo: the fake docker did not start" >&2; exit 1; }; sleep 0.1; done
  fi
}
# every docker and herdr lookup of the view goes to the fakes; state and folds stay in the demo folder
DEMO_ENV="STACKS_DOCKER_SOCKET=$D/docker.sock STACKS_DOCKER_BIN=$D/bin/docker STACKS_HERDR_BIN=$D/bin/herdr STACKS_CGROUP_ROOT=$D/cgroup HERDR_STACKS_STATE_DIR=$D/state HERDR_PLUGIN_STATE_DIR=$D/plugin-state HERDR_PLUGIN_CONFIG_DIR=$D/plugin-config"
demo_env() { env $DEMO_ENV "$@"; }
# what herdr and the panel create outside the demo folder the first time; clean removes only what wasn't there
# (parents before children: clean walks the list backwards)
HSTATE="${XDG_STATE_HOME:-$HOME/.local/state}" HCONF="${XDG_CONFIG_HOME:-$HOME/.config}/herdr"
outside() { printf '%s\n' "$HCONF/plugins" "$HCONF/plugins/config" "$HCONF/plugins.json" "$HSTATE/herdr/plugins/stacks" \
  "$HCONF/plugins/config/stacks" "$HOME/.local/state/herdr-panels" "$HOME/.local/state/herdr-panels/${HERDR_TAB_ID:-none}.json"; }
note_outside() { outside | while read -r p; do [ -e "$p" ] || grep -qxF "$p" "$D/created" 2>/dev/null || echo "$p" >> "$D/created"; done; }

case "${1:-}" in
  ""|here)
    ensure
    if [ "${1:-}" != here ] && in_herdr; then
      note_outside
      if ! herdr plugin list --plugin stacks 2>/dev/null | grep -q "^- stacks"; then
        herdr plugin link "$HERE" >/dev/null && touch "$D/linked" && echo "demo: linked the stacks plugin in herdr (sh demo.sh clean unlinks it)"
      fi
      set --
      for e in $DEMO_ENV "STACKS_PREV_PANE=$HERDR_PANE_ID"; do set -- "$@" --env "$e"; done
      # like the stacks.toggle key, but on the pretend machine: a pane on the right edge, sized by the plugin
      pane=$(herdr plugin pane open --plugin stacks --entrypoint panel --placement split --direction "${DEMO_DIRECTION:-right}" \
        --target-pane "${DEMO_TARGET_PANE:-$HERDR_PANE_ID}" "$@" |
        node -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>console.log(JSON.parse(s).result.plugin_pane.pane.pane_id))')
      echo "$pane" > "$D/pane"
      (cd "$HERE" && node --no-warnings -e 'import("./herdr.ts").then((h)=>h.place(process.argv[1],42,()=>{},!!process.env.DEMO_STACKED))' "$pane")
      echo "demo: panel is $pane, on pretend stacks only. esc goes back to your pane, q closes it."
      echo "      Try: j/k, enter on demo-api (takes you back here), s on demo-e2e, d then y on demo-search,"
      echo "      x to keep, space to fold, ? for all keys. sh demo.sh reset brings the stacks back."
    else
      cd "$HERE" && demo_env node --no-warnings stacks.ts
    fi ;;
  sizes)
    started=; ours || started=1
    ensure
    (cd "$HERE" && demo_env node --no-warnings stacks.ts --refresh)
    for s in "42 30" "60 14" "42 12" "30 10" "20 6" "16 4"; do
      set -- $s
      printf '\n── %s columns x %s rows ──\n' "$1" "$2"
      (cd "$HERE" && demo_env node --no-warnings stacks.ts --snapshot --width "$1" --height "$2")
    done
    if [ -n "$started" ] && ours; then kill "$pid"; rm -f "$D/docker.pid" "$D/docker.sock"; fi ;;
  reset) setup; echo "demo: the six pretend stacks are back in $D" ;;
  clean)
    if in_herdr && [ -r "$D/pane" ]; then herdr plugin pane close "$(cat "$D/pane")" >/dev/null 2>&1 || true; fi
    if [ -e "$D/linked" ]; then herdr plugin unlink stacks >/dev/null 2>&1 && echo "demo: unlinked the stacks plugin"; fi
    if ours; then kill "$pid" && echo "demo: stopped the fake docker"; fi
    # newest first: the registry file before its folder. A shared registry that still lists a panel stays.
    if [ -r "$D/created" ]; then
      outside > "$D/known"
      sed '1!G;h;$!d' "$D/created" | while read -r p; do
        grep -qxF "$p" "$D/known" || continue
        case "$p" in
          */herdr-panels|"$HCONF/plugins"|"$HCONF/plugins/config") rmdir "$p" 2>/dev/null || true ;;
          */plugins.json) [ "$(tr -d ' \n' < "$p" 2>/dev/null)" = "[]" ] && rm -f "$p" ;;
          */herdr-panels/*.json) grep -q '"plugin"' "$p" 2>/dev/null || rm -f "$p" ;;
          *) rm -rf "$p" ;;
        esac
      done
    fi
    # only a folder this script made: it carries the marker file
    if [ -e "$D/.stacks-demo" ]; then rm -rf "$D"; echo "demo: removed $D"; elif [ -e "$D" ]; then echo "demo: $D has no demo marker, left as it is" >&2; fi ;;
  *) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
