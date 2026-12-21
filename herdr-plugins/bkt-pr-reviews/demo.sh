#!/bin/sh
# Demo of the PR reviews panel on SYNTHETIC data (test/sample.ts: workspace "acme", made-up PRs and people).
# Nothing reaches Bitbucket: no poller starts, no review session starts, no git runs, bkt is never called.
# Your config and data are not touched: everything lives in $BKT_PR_REVIEWS_DEMO_DIR
# (default ~/.cache/bkt-pr-reviews-demo).
#   sh demo.sh          the panel: inside the herdr TUI as a side panel (zoomed when the tab is narrow),
#                       in any other terminal right there
#   sh demo.sh here     the view in this terminal, also inside herdr (resize it to see it adapt)
#   sh demo.sh sizes    print the view at a few terminal sizes
#   sh demo.sh clean    close the demo panel, unlink the plugin if this script linked it, delete the demo data
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
D="${BKT_PR_REVIEWS_DEMO_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/bkt-pr-reviews-demo}"
NOW=2026-12-20T12:00:00Z # the sample's clock, so ages read as in the tests
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>23||(a===23&&b>=6)?0:1)' 2>/dev/null ||
  { echo "demo: needs node 23.6 or newer on PATH (found $(node --version 2>/dev/null || echo none))" >&2; exit 1; }

note() { echo "demo: synthetic data (test/sample.ts). Nothing reaches Bitbucket, no poller and no review sessions start."; }
setup() {
  mkdir -p "$D/data" "$D/config" "$D/panel"
  node --no-warnings "$HERE/test/sample.ts" "$D/data"
  printf 'workspace = "acme"\n' > "$D/config/config.toml"
}
ensure() { [ -e "$D/data/cache.json" ] || setup; }
# BKT_PR_REVIEWS_DEMO=1 turns off the poller, sessions and git in the view and the CLI (config.ts, isDemo)
DEMO_VARS="BKT_PR_REVIEWS_DEMO=1 BKT_PR_REVIEWS_STATE=$D/data BKT_PR_REVIEWS_CONFIG_DIR=$D/config HERDR_PLUGIN_STATE_DIR=$D/panel BKT_PR_REVIEWS_NOW=$NOW"
demo_env() { env BKT_PR_REVIEWS_DEMO=1 BKT_PR_REVIEWS_STATE="$D/data" BKT_PR_REVIEWS_CONFIG_DIR="$D/config" \
  HERDR_PLUGIN_STATE_DIR="$D/panel" BKT_PR_REVIEWS_NOW="$NOW" "$@"; }
in_herdr() { [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; }
# herdr sets HERDR_BIN_PATH in its panes; PATH may not have herdr
HERDR="${HERDR_BIN_PATH:-herdr}"

case "${1:-}" in
  ""|here)
    ensure
    note
    if [ "${1:-}" != here ] && in_herdr; then
      if ! "$HERDR" plugin list --plugin bkt-pr-reviews 2>/dev/null | grep -q "^- bkt-pr-reviews"; then
        "$HERDR" plugin link "$HERE" >/dev/null || { echo "demo: couldn't link the plugin with $HERDR" >&2; exit 1; }
        touch "$D/linked"
        echo "demo: linked the bkt-pr-reviews plugin in this herdr (sh demo.sh clean unlinks it). While linked, its"
        echo "      startup hook starts the real poller the next time the herdr server starts."
      fi
      # like the bkt-pr-reviews.toggle key, but with the demo data: a pane on the right edge, sized by the plugin
      set --
      for v in $DEMO_VARS; do set -- "$@" --env "$v"; done
      pane=$("$HERDR" plugin pane open --plugin bkt-pr-reviews --entrypoint panel --placement split --direction "${DEMO_DIRECTION:-right}" \
        --target-pane "${DEMO_TARGET_PANE:-$HERDR_PANE_ID}" "$@" --env "BKT_PR_REVIEWS_PREV_PANE=$HERDR_PANE_ID" |
        node -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>{try{console.log(JSON.parse(s).result.plugin_pane.pane.pane_id)}catch{}})')
      [ -n "$pane" ] || { echo "demo: herdr didn't open the panel (see the error above)" >&2; exit 1; }
      echo "$pane" > "$D/pane"
      (cd "$HERE" && node --no-warnings -e 'import("./herdr.ts").then((h)=>h.place(process.argv[1],42,()=>{},!!process.env.DEMO_STACKED))' "$pane")
      echo "demo: panel is $pane. esc goes back to your pane, q closes it. Try: j/k, tab, space, s and S (queue),"
      echo "      a and o (the URL is printed), x twice, ? for all keys."
    else
      cd "$HERE" && demo_env node --no-warnings panel.ts
    fi ;;
  sizes)
    ensure
    note
    for s in "42 30" "80 14" "34 12" "28 10" "22 6" "16 4"; do
      set -- $s
      printf '\n── %s columns x %s rows ──\n' "$1" "$2"
      (cd "$HERE" && demo_env node --no-warnings panel.ts --snapshot --width "$1" --height "$2")
    done ;;
  clean)
    if in_herdr && [ -r "$D/pane" ]; then "$HERDR" plugin pane close "$(cat "$D/pane")" >/dev/null 2>&1 || true; fi
    if [ -e "$D/linked" ]; then "$HERDR" plugin unlink bkt-pr-reviews >/dev/null 2>&1 && echo "demo: unlinked the bkt-pr-reviews plugin"; fi
    rm -rf "$D"; echo "demo: removed $D" ;;
  *) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
