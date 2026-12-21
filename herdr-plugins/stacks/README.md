# stacks

A right side panel for herdr with the compose stacks on this machine: memory in use, which herdr panes use
them, and the ones nobody uses anymore (orphans) on top. Stop, down or keep them from the panel. Spec:
`specs/herdr-tidy.md`; look and keys follow `herdr-plugins/UI.md`.

Who uses a stack comes from the `herdr-tidy` Claude plugin (`plugins/herdr-tidy`): its hooks record which
session's Bash calls started or touched a stack, and send a herdr notification when a stack's users are all
gone. Without that plugin every running stack shows as unattributed.

## Use

- herdr TUI: install the plugin and bind `stacks.toggle` to a key in your herdr config:

  ```toml
  [[keys.command]]
  key = "prefix+d"
  type = "plugin_action"
  command = "stacks.toggle"
  description = "stacks panel"
  ```

- Any terminal: `node herdr-plugins/stacks/stacks.ts`.
- Programs: `node herdr-plugins/stacks/stacks.ts state --json`, and `stop`, `down`, `keep`, `stop-orphans`,
  `keep-orphans`, `orphans [--new]` with `--json`. Envelope and exit codes are in `json.ts`.

Needs Node 23.6 or newer as `node` on the system PATH (the herdr server doesn't use mise or nvm), and access to
the docker socket.

## Keys

`enter` go to the stack's live user, `s` stop, `d` down (asks once, never removes volumes), `x` keep an orphan
until it restarts, `S` `X` the same for all orphans, `space` fold, `r` refresh, `esc` back to the previous
pane, `q` close, `?` all keys. Stopped stacks are shown, never acted on.

## Data

- `~/.local/state/herdr-stacks/`: `usage.jsonl` (written by the hooks), `snapshot.json`, `marks.json`
  (orphans told about and kept, per stack start), `docker.json` (the docker cache), `jobs.json` (stop and down
  in the background).
- Fold state in herdr's plugin state dir; `config.toml` (`icons = "unicode" | "nerd" | "ascii"`, `width`) in
  herdr's plugin config dir, else `~/.config/herdr/plugins/config/stacks/`.

Docker is slow on a loaded machine, so the panel and the CLI show cached figures (refreshed every few seconds,
with their age when old), and stop and down run in the background: the row shows `⟳` and resolves in place.

## Demo

On a pretend machine: six compose stacks served by a small fake docker in `~/.cache/stacks-demo`
(`STACKS_DEMO_DIR`). Every key works, `s` and `d` included, and they change only the pretend stacks: the demo
never calls the real docker.

```sh
sh herdr-plugins/stacks/demo.sh          # inside herdr: a side panel (zoomed on a narrow tab); elsewhere the view here
sh herdr-plugins/stacks/demo.sh here     # the view in this terminal, also inside herdr; resize it to see it adapt
sh herdr-plugins/stacks/demo.sh sizes    # frames at 42x30, 60x14, 42x12, 30x10, 20x6, 16x4
sh herdr-plugins/stacks/demo.sh reset    # the six stacks back as they were
sh herdr-plugins/stacks/demo.sh clean    # close the panel, unlink the plugin if the demo linked it, stop the fake
                                         # docker, remove what the demo created, delete the demo folder
```

Inside herdr the demo links the plugin when it isn't linked yet. The "in use" stack's user is your own pane,
so enter on that row takes you back.

## Development

```sh
node --test 'herdr-plugins/stacks/test/*.test.ts'
STACKS_DOCKER_IT=1 node --test herdr-plugins/stacks/test/docker-it.test.ts   # real docker, own throwaway project
node herdr-plugins/stacks/stacks.ts --snapshot --fixture --width 42 --height 40 [--select N] [--icons ascii]
```

Run tests with `HERDR_SOCKET_PATH` unset. They use a fake Docker Engine API on a unix socket, fake `docker`
and `herdr` binaries and fake cgroup files (`test/world.ts`). `format.ts`, `docker.ts` and `host.ts` must
stay byte-identical to `plugins/herdr-tidy/lib/`; a test checks it.

Files: `stacks.ts` (entry: view, toggle, snapshot, CLI), `view.ts` (rows, render, keys; pure), `app.ts`
(backend: state document, cache, actions, jobs), `json.ts` (CLI envelope), `format.ts` (contract with the
hooks), `docker.ts` (Engine API, cache refresh, compose), `host.ts` (herdr calls), `text.ts` and `herdr.ts`
(copied from the journal plugin).
