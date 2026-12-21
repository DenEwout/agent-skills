#!/bin/sh
# One demo of the three herdr panels (stacks, PR reviews, journal), all on throwaway data: pretend docker
# stacks, made-up pull requests, a demo vault. Nothing real is read or changed.
#   sh demo.sh          inside the herdr TUI: the three panels in one column on the right of this pane
#                       On a tab too narrow for that, and in any other terminal: the three views one
#                       after the other in this terminal, q moves to the next (journal: tab first).
#   sh demo.sh sizes    print all three views at a few terminal sizes
#   sh demo.sh clean    close the panels, unlink the plugins this demo linked, delete the demo data
# Each panel also has its own demo.sh with more modes (journal: sh journal/demo.sh journaler).
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
CACHE="${XDG_CACHE_HOME:-$HOME/.cache}"
# a plugin lives next to this script once its branch is merged, until then in its own worktree
find_plugin() {
  for d in "$HERE/$1" "$HERE/../../$2/herdr-plugins/$1"; do
    [ -r "$d/demo.sh" ] && { (cd "$d" && pwd); return; }
  done
  echo "demo: can't find the $1 plugin (looked in $HERE and ../$2)" >&2; return 1
}
STACKS=$(find_plugin stacks agent-skills-tidy)
PRS=$(find_plugin bkt-pr-reviews agent-skills-bkt-pr-reviews)
JOURNAL=$(find_plugin journal agent-skills)
in_herdr() { [ "${HERDR_ENV:-}" = 1 ] && [ -n "${HERDR_PANE_ID:-}" ]; }
# room for a 42-column panel column next to this pane?
wide() { (cd "$JOURNAL" && node --no-warnings -e 'import("./herdr.ts").then(async (h)=>process.exit(h.fitsBeside((await h.call("pane.layout",{pane_id:process.argv[1]})).layout,42)?0:1)).catch(()=>process.exit(1))' "$HERDR_PANE_ID"); }

case "${1:-}" in
  "")
    if in_herdr && wide; then
      sh "$JOURNAL/demo.sh" >/dev/null
      top=$(cat "${JOURNAL_DEMO_DIR:-$CACHE/journal-demo}/pane")
      DEMO_TARGET_PANE="$top" DEMO_DIRECTION=down DEMO_STACKED=1 sh "$PRS/demo.sh" >/dev/null
      mid=$(cat "${BKT_PR_REVIEWS_DEMO_DIR:-$CACHE/bkt-pr-reviews-demo}/pane")
      DEMO_TARGET_PANE="$mid" DEMO_DIRECTION=down DEMO_STACKED=1 sh "$STACKS/demo.sh" >/dev/null
      echo "demo: three panels on the right, top to bottom: journal, PR reviews, stacks. All data is made up."
      echo "      Click a panel or move focus to it. In each: j/k move, ? shows all keys, esc comes back here,"
      echo "      q closes it (journal: tab first, q types into its input box)."
      echo "      journal:  type a line such as: 30min BILLING-2900 call with Sam   (enter on a ~ line confirms it)"
      echo "      reviews:  tab switches lists, s and S queue a review, x twice dismisses"
      echo "      stacks:   s stops demo-e2e, d then y removes demo-search, space folds a section"
      echo "      Done: sh $0 clean"
    else
      echo "demo: no room for a side column here, so the three views come one after the other in this terminal:"
      echo "      stacks, PR reviews, journal. q closes a view and opens the next. In the journal the cursor"
      echo "      starts in the input box: press tab first, then q (or ctrl+c)."
      printf '      enter to start '; read -r _
      for p in "$STACKS" "$PRS" "$JOURNAL"; do sh "$p/demo.sh" here; done
    fi ;;
  sizes) for p in "$JOURNAL" "$PRS" "$STACKS"; do printf '\n════ %s ════\n' "$(basename "$p")"; sh "$p/demo.sh" sizes; done ;;
  clean) for p in "$JOURNAL" "$PRS" "$STACKS"; do sh "$p/demo.sh" clean; done ;;
  *) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
