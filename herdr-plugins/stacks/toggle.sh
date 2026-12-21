#!/bin/sh
# The stacks.toggle action. Runs the native toggle (../panel-toggle, built on install when cargo is there),
# which answers about 0.1 s sooner than Node can start; without it, the same toggle in Node (stacks.ts).
bin=../panel-toggle/target/release/panel-toggle
if [ -x "$bin" ] && [ -n "$HERDR_PLUGIN_STATE_DIR" ] && [ -n "$HERDR_SOCKET_PATH" ]; then
  exec "$bin" --plugin "${HERDR_PLUGIN_ID:-stacks}" --width 42 --width-range 30:120 --env-prev STACKS_PREV_PANE
fi
exec node --import ./cache.ts stacks.ts --toggle
