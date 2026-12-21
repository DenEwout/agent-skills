#!/bin/sh
# The journal.toggle action. Runs the native toggle (../panel-toggle, built on install when cargo is there),
# which answers about 0.1 s sooner than Node can start; without it, the same toggle in Node (journal.ts).
bin=../panel-toggle/target/release/panel-toggle
if [ -x "$bin" ] && [ -n "$HERDR_PLUGIN_STATE_DIR" ] && [ -n "$HERDR_SOCKET_PATH" ]; then
  exec "$bin" --plugin "${HERDR_PLUGIN_ID:-journal}" --width 42 --width-range 30:120 --env-prev AUTO_JOURNAL_PREV_PANE --env-cwd AUTO_JOURNAL_CWD
fi
exec node --import ./cache.ts journal.ts --toggle
