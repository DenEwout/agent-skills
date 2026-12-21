#!/bin/sh
# The bkt-pr-reviews.toggle action. Runs the native toggle (../panel-toggle, built on install when cargo is there),
# which answers about 0.1 s sooner than Node can start; without it, the same toggle in Node (panel.ts).
bin=../panel-toggle/target/release/panel-toggle
[ -n "$BKT_PR_REVIEWS_CONFIG_DIR" ] && export HERDR_PLUGIN_CONFIG_DIR="$BKT_PR_REVIEWS_CONFIG_DIR"
if [ -x "$bin" ] && [ -n "$HERDR_PLUGIN_STATE_DIR" ] && [ -n "$HERDR_SOCKET_PATH" ]; then
  exec "$bin" --plugin "${HERDR_PLUGIN_ID:-bkt-pr-reviews}" --width 42 --width-range 34:60 --env-prev BKT_PR_REVIEWS_PREV_PANE --env-cwd BKT_PR_REVIEWS_CWD
fi
exec node --import ./cache.ts panel.ts --toggle
