#!/bin/sh
# Demo of the journal panel and the journaler on throwaway data. Your vaults and config are not touched:
# everything lives in $JOURNAL_DEMO_DIR (default ~/.cache/journal-demo).
#   sh demo.sh            the panel: inside the herdr TUI as a side panel (zoomed when the tab is narrow),
#                         in any other terminal right there
#   sh demo.sh here       the view in this terminal, also inside herdr (resize it to see it adapt)
#   sh demo.sh sizes      print the view at a few terminal sizes
#   sh demo.sh journaler  a real journaler run (one Sonnet call, a few cents) on a day with only your own
#                         lines, then the diff of what it wrote
#   sh demo.sh reset      rebuild the demo day (the other modes keep today's demo note once it exists)
#   sh demo.sh clean      close the demo panel, unlink the plugin if this script linked it, delete the data
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
D="${JOURNAL_DEMO_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/journal-demo}"
REAL_HOME="$HOME"
node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>23||(a===23&&b>=6)?0:1)' 2>/dev/null ||
  { echo "demo: needs node 23.6 or newer on PATH (found $(node --version 2>/dev/null || echo none))" >&2; exit 1; }

setup() { mkdir -p "$D"; node "$HERE/demo/setup.ts" "$D" "${1:-after}" >/dev/null; }
# keep what is there for today (your edits, a journaler run); build the demo day when there is none
ensure() { [ -e "$D/vault/Notes/Work/ACME/Journal/$(date +%F)-daily.md" ] || setup after; }
# the view and the journaler read config and state under HOME; the claude stand-in puts the real HOME back
demo_env() { env HOME="$D/home" AUTO_JOURNAL_CWD="$D/code/acme" AUTO_JOURNAL_CLAUDE="$D/claude" PATH="$PATH" "$@"; }
in_herdr() { [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; }

case "${1:-}" in
  ""|here)
    ensure
    if [ "${1:-}" != here ] && in_herdr; then
      if ! herdr plugin list --plugin journal 2>/dev/null | grep -q "^- journal"; then
        herdr plugin link "$HERE" >/dev/null && touch "$D/linked" && echo "demo: linked the journal plugin in herdr (sh demo.sh clean unlinks it)"
      fi
      # like the journal.toggle key, but with the demo data: a pane on the right edge, sized by the plugin
      pane=$(herdr plugin pane open --plugin journal --entrypoint panel --placement split --direction "${DEMO_DIRECTION:-right}" \
        --target-pane "${DEMO_TARGET_PANE:-$HERDR_PANE_ID}" --env "HOME=$D/home" --env "AUTO_JOURNAL_CWD=$D/code/acme" \
        --env "AUTO_JOURNAL_CLAUDE=$D/claude" --env "AUTO_JOURNAL_PREV_PANE=$HERDR_PANE_ID" |
        node -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>console.log(JSON.parse(s).result.plugin_pane.pane.pane_id))')
      echo "$pane" > "$D/pane"
      (cd "$HERE" && node --no-warnings -e 'import("./herdr.ts").then((h)=>h.place(process.argv[1],42,()=>{},!!process.env.DEMO_STACKED))' "$pane")
      echo "demo: panel is $pane. esc goes back to your pane, q closes it. Try: tab, j/k, enter on a ~ line, + and -,"
      echo "      [ for yesterday, ? for all keys, and type a line such as: 30min BILLING-2900 call with Sam"
    else
      cd "$HERE" && demo_env node --no-warnings journal.ts
    fi ;;
  sizes)
    ensure
    for s in "42 30" "60 12" "34 12" "28 10" "22 6"; do
      set -- $s
      printf '\n── %s columns x %s rows ──\n' "$1" "$2"
      (cd "$HERE" && demo_env node --no-warnings journal.ts --snapshot --width "$1" --height "$2" --focus note)
    done ;;
  journaler)
    setup before
    note=$(ls "$D"/vault/Notes/Work/ACME/Journal/*-daily.md | tail -1)
    cp "$note" "$D/before.md"
    echo "demo: the day before the journaler runs (only your own lines):"; echo; sed -n '/^## Notes/,/^## Open todos/p' "$note" | sed '$d'
    echo "demo: running the journaler on the demo activity log (two sessions, one Sonnet call) ..."
    demo_env node --no-warnings "$REPO/plugins/beta/journaler/run.ts" --scope acme --final
    echo; echo "demo: what it changed (lines ending in ^auto-... are its own; yours are untouched):"; echo
    diff -u "$D/before.md" "$note" | sed 1,2d || true
    echo; echo "demo: see it in the panel with: sh demo.sh here   (sh demo.sh reset brings the prepared day back)" ;;
  reset) setup after; echo "demo: rebuilt the demo day in $D" ;;
  clean)
    if in_herdr && [ -r "$D/pane" ]; then herdr plugin pane close "$(cat "$D/pane")" >/dev/null 2>&1 || true; fi
    if [ -e "$D/linked" ]; then herdr plugin unlink journal >/dev/null 2>&1 && echo "demo: unlinked the journal plugin"; fi
    rm -rf "$D"; echo "demo: removed $D" ;;
  *) sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
