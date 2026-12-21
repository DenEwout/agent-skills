# Herdr tidy and compose stacks: spec

Status: design agreed in a sparring session on 2026-12-20. Built in the `agent-skills-tidy` worktree (branch
`herdr-tidy`): backend and CLI, terminal view, and the Claude plugin with its three hooks, all with tests
(`node --test 'herdr-plugins/stacks/test/*.test.ts' 'tests/herdr-tidy/*.test.ts'`). Not yet installed or
linked into a live herdr or Claude config. The Herdr desktop app is not a target (dropped on 2026-12-20, see
`herdr-plugins/UI.md`).

## Goal

Two chores I keep doing by hand in herdr should happen on their own:

1. New sessions end up as a workspace called `personal` with a tab called `1` and an unlabelled pane. Three of
   those next to each other are indistinguishable. Sessions should name themselves.
2. Compose stacks started by agents keep running after the work is done and eat the VPS's memory. I want to
   see which stacks run, who uses them, and be asked about the ones nobody uses anymore.

## Decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Tidy scope | A session tidies only its own pane, tab and workspace. Never other sessions' things. |
| 2 | Tidy trigger | `UserPromptSubmit`, first prompt of the session only. Detached script, hook returns at once. |
| 3 | Who picks names | A script, from Claude's terminal title. No LLM. |
| 4 | Workspace name | First session wins: a default label becomes `<folder>: <title-slug>`. Later sessions leave it. |
| 5 | Renames | Once. Only default labels are touched. Names don't follow the session when its topic drifts. |
| 6 | Layout | No moves, no splits, no swaps. Names only. |
| 7 | Stack attribution | Snapshot diff of the compose projects around Bash calls, recorded per session and pane. |
| 8 | When a user is gone | Its herdr pane is closed or no longer hosts an agent. Not based on session id. |
| 9 | Orphan check | On `SessionEnd` (reason not `clear`), plus piggybacked on `Stop` at most once per 30 minutes. |
| 10 | Unattributed stacks | Shown in the view, never trigger a prompt. |
| 11 | Stacks UI | One right side panel on a shortcut, following `herdr-plugins/UI.md`. The orphan check sends a herdr notification; the panel opens with orphans on top and preselected. No popup. |
| 12 | Default answer | Keep. Nothing is stopped without a keypress in the panel. |
| 13 | Packaging | Own Claude plugin plus own herdr plugin, in this repo, no files shared with auto-journal. |
| 14 | Build | Now, in a third worktree (`agent-skills-tidy`, branch `herdr-tidy`). |
| 15 | Stopped stacks | Shown folded at the bottom, never acted on (no stop, no down), never an orphan. |

## Architecture

```
 Claude Code session (top-level, in herdr)
   UserPromptSubmit (first) ──► tidy.ts (detached) ──► herdr pane/tab/workspace rename
   PostToolUse (Bash) ────────► stacks-record.ts (gate, then detached) ──► usage.jsonl, snapshot.json, docker.json
   Stop / SessionEnd ─────────► orphan-check.ts (detached) ──► herdr notification ("stacks: <project> has no users")

 herdr side panel (terminal view) ◄── key bound to stacks.toggle
   stacks.ts (view) ──► app.ts (backend) ──► docker.ts (Engine API, cached), host.ts (herdr pane list), format.ts
   keys: enter go to user, s stop, d down, x keep
```

Three layers (`herdr-plugins/UI.md`, Layers):

1. **Backend** (`herdr-plugins/stacks/`: `app.ts`, `json.ts`, `docker.ts`, `host.ts`, `format.ts`): all logic
   and all writes, plus the JSON CLI. No terminal and no UI code. Its only herdr call is liveness
   (`herdr pane list`), behind `host.ts`.
2. **Terminal view** (`stacks.ts`, `view.ts`): the panel. Calls the same backend functions as the CLI.
   `node stacks.ts` runs it in any terminal.
3. **herdr layer** (`herdr-plugin.toml`, `herdr.ts`): toggle and the shared panel registry.

There is no launcher script. In the herdr TUI the key bound to `stacks.toggle` opens the panel; elsewhere the
view is `node stacks.ts` and the CLI is `node stacks.ts state --json` (same entry).

The **Claude plugin** (`plugins/herdr-tidy/`) holds the hooks. They share the contract with the backend through
byte-identical copies of `format.ts`, `docker.ts` and `host.ts` in `plugins/herdr-tidy/lib/` (each plugin
installs from its own subfolder; a test keeps the copies identical).

All hooks exit immediately, doing nothing, when the session isn't a top-level interactive one inside herdr:
`HERDR_ENV=1` and `HERDR_PANE_ID` set, `CLAUDE_CODE_ENTRYPOINT` is `cli` (or unset) and
`CLAUDE_CODE_SESSION_ATTENDED` isn't `0` (`HERDR_ENV` leaks into headless children, so it isn't enough alone).
This is the gate of `plugins/beta/hooks/activity.ts`, without its `hc` branch. Subagents are excluded because
`SubagentStop` isn't registered. `HERDR_TIDY_SKIP=1` turns all hooks off.

A user of a stack is a herdr pane: the usage log stores `pane: {id, label}`.

### Backend CLI

`node stacks.ts <command> [--json]`, in the envelope all my plugins share (journal's `json.ts`):

- `state --json`: `{ v: 1, ts, title: "stacks", summary: "3 running  9.2G", running, total_memory, memory,
  docker: { refreshed_at, age_s, stale, refreshing, error? }, herdr: "ok" | "unknown" | "not asked",
  sections: [ { id, title, count, summary, folded, empty?, items: [...] } ], errors: [] }`.
  Sections, always all five, in this order: `orphans`, `in-use`, `kept`, `unattributed`, `stopped`.
  Item: `{ id, section, kind: "stack", status, text, detail, state: running | partial | stopped,
  containers: { running, total }, memory, memory_text, started_at?, uptime_minutes?, uptime, working_dir?,
  config_files, users: [ { id, label, status: live | gone | unknown, live, agent_status?, session_id,
  last_seen } ], job?: { action, status: running | failed, started, error? }, focus?, actions }`.
  The item id is the compose project name: unique per docker host, stable across calls. `actions` lists what
  is possible now: `focus` (front end only: go to the pane in `focus`), `stop`, `down`, `keep`.
- `stop <id>...`, `down <id>...`, `keep <id>...`, `stop-orphans`, `keep-orphans`: each returns
  `{ v: 1, ok, message, state }`.
- `orphans --new`: orphans nobody was told about for this stack start, marked as told; adds `orphans: [ids]`.
  `orphans` without `--new` lists them and marks nothing.
- Exit code 0 when ok, 1 when not, 2 on a usage error. JSON only on stdout, nothing on stderr when ok, never a
  prompt, works with stdin closed and without a terminal. No confirmation in the CLI: the view asks.

Timing (UI.md: `state` within 1 second, aim under 0.5s). Docker on the VPS is slow: the bare
`GET /containers/json` takes 0.5 to 1.4s at the usual load, `docker compose ls --all` 0.8 to 1.6s, `docker ps`
1.2 to 3.4s, `docker stats --no-stream` 2.5s. So:

- Docker is read only through a cache, `~/.local/state/herdr-stacks/docker.json` (`DockerCache` in
  `format.ts`), stamped with the moment docker was asked. Whoever reads docker writes it: the background
  refresh, the terminal view's own poll, and the hook's snapshot job.
- `state` uses the cache as it is. When it's older than 5 seconds, `state` starts one detached refresh
  (`stacks.ts --refresh`, guarded by `refresh.lock`) and returns the old figures with `docker.age_s`, `stale`
  and `refreshing`. `stale` is true only when the last refresh failed or no refresh landed for 60 seconds: a
  cache that refreshes itself is a few seconds old while someone looks, and that age is no news. Only without any cache does it wait for the first refresh, until 400 ms after the process
  started, and then answers anyway (empty, with `reading docker, try again in a moment` in `errors`).
- Docker is read through the Engine API on the unix socket, not the CLI (the CLI's own start-up is most of its
  cost). Memory comes from the cgroup v2 files (`memory.current` minus `inactive_file`, as `docker stats`
  counts it), which cost nothing; only containers without such a file use the one-shot stats endpoint, with a
  2s timeout, inside the refresh. Start times come from `GET /containers/<id>/json`, in parallel, also inside
  the refresh.
- Liveness (`herdr pane list`) is asked inline, only when some stack has a recorded user, with a 600 ms limit;
  it takes 20 to 60 ms. If herdr doesn't answer, its users count as `unknown`, which is never "gone".
- `stop` and `down` write a job to `jobs.json`, start `stacks.ts --job <action> <id>` detached and return at
  once with the row's `job.status: running`. The job runs `docker compose -p <id> stop|down` (never `-v`),
  refreshes the cache, then removes the job (worked) or stores its error (failed: shown for 10 minutes or until
  the next action on that stack). A job whose process died shows as failed with `interrupted`.
- Measured: `state --json` 170 to 390 ms with a warm cache on the VPS; a test keeps it under 1 second with a
  fake docker that takes 2.5s per call.

Before acting, every id is checked against the state: only projects docker listed, running, and without a
running job are touched.

## 1. Tidy

The hook knows where it is from its env: `HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`.

- First-prompt detection: a marker file per `session_id` under `~/.local/state/herdr-tidy/`. Present means
  done. Resume and `/clear` get a new chance, which is harmless because only default labels are touched.
- The detached script polls `herdr pane get` for the pane's `terminal_title_stripped` until it's no longer
  the shell prompt (`user@host: path`), for at most 60 seconds. No title in time: fall back to a slug of the
  first prompt's first words.
- Slug: lowercase, ASCII, hyphens, at most 4 words and 32 characters. Dutch titles stay Dutch.
- A label is **default** when it's empty, a number, `shell`, or equal to the basename of the pane's cwd or of
  one of its parent folders (`personal`, `acme`, a repo name). Anything else is deliberate, mine or the
  script's, and is never changed.
- Renames, each only if the current label is default:
  - pane: the slug
  - tab: the slug, only if the tab has one pane or this is its first agent pane
  - workspace: `<folder>: <slug>`, where `<folder>` is the group or repo folder the session started in
- A label of the form `<folder>: <something>` isn't default, so the first session wins without any state.
- No lock. Two sessions in one workspace can race on the workspace name; either result is fine.

Not doing: layout moves, renaming panes without a Claude session, following title changes, and tidying other
workspaces. A manual `/herdr-tidy` command for a global clean-up can come later if I miss it.

## 2. Stack attribution

Docker knows a compose project and its working dir, not who asked for it. My stacks usually start through an
e2e script or a build target, so matching `docker compose up` in the command text isn't enough.

- `PostToolUse` on `Bash`. The hook itself only checks the gate: the command mentions `docker`, `compose`,
  `e2e`, `testcontainers`, or the call took longer than 5 seconds (`duration_ms` in the hook input). Everything
  else exits in a few milliseconds. A match starts the snapshot job detached, because reading docker takes
  about a second here.
- The job reads the projects (`docker.ts`), writes the docker cache, and compares with the last snapshot
  (`~/.local/state/herdr-stacks/snapshot.json`, under `state.lock`, an exclusive lock file: Node has no
  `flock`).
  - A project that's new and running, went from stopped to running, or has a later start time: record `started`.
  - A command naming an existing project or its working dir, run from inside its working dir, or run from a
    folder above it with one of the keywords: record `touched`.
  - A project that disappeared: record `removed`.
  - Without a previous snapshot nothing counts as started, so stacks from before the install stay unattributed.
- Record: `{ts, event, project, working_dir, session_id, pane: {id, label}, cwd}` appended to `usage.jsonl`.
- A stack's **start** is the earliest `StartedAt` of its running containers.
- **Users** of a stack are the panes with a `started` or `touched` record since the stack's current start.
- A stack with no record since its start is **unattributed**: started from a shell, by a loop, or before
  install.

## 3. Orphans

- A user is **live** when `herdr pane list` still has that pane id and the pane hosts an agent (has an `agent`
  field). `/clear` and resuming in the same pane keep the pane, so they don't count as leaving. A pane moved to
  another workspace gets a new id; the check follows it through the recorded `session_id` in
  `agent_session.value`.
- A stack is an **orphan** when it is running, has at least one recorded user, and none of them is live.
  Unknown liveness (herdr didn't answer) never makes an orphan.
- **Kept**: an orphan I pressed `x` on. Stored per stack start in `marks.json`; a restart makes it an orphan
  again.
- The check runs:
  - on `SessionEnd` when `reason` isn't `clear`, after a short delay so the pane has time to close
  - on `Stop` of any session, at most once per 30 minutes, to catch crashed sessions and closed panes
- For each orphan not told about before: one herdr notification, `stacks: invoicing-e2e has no users`, body
  `4.1G in use · open the stacks panel: s stop, d down, x keep`. "Told" is stored per stack start in
  `marks.json`, so a kept or ignored stack gets no second notification until it's restarted. The panel doesn't
  open itself and never takes focus.
- Nothing is ever stopped by the check itself.

## 4. Stacks panel

Follows `herdr-plugins/UI.md` in everything: surface, keys, layout, colours, icons, wording, code. Reference
code is `herdr-plugins/journal/`; copy from it, don't import. Only what's specific to stacks is listed here.

- The view is a standalone terminal program: `node stacks.ts` works in any terminal at any size. The
  herdr plugin (manifest, `herdr.ts`, toggle, panel registry) is a thin layer around it and the only part
  that calls herdr for the panel.
- Three icon sets: `unicode`, `nerd`, `ascii`.
- Location: `herdr-plugins/stacks/`. One action, `stacks.toggle`, bound to one key. Right side panel, 42
  columns. A tab narrower than 82 columns (panel plus 40) gets the panel zoomed: split as usual, then
  `pane.zoom` on; toggling to an open panel in such a tab zooms it too; `Esc` unzooms before it focuses the
  pane I came from (`fitsBeside`, `place`, `focusBack` in the copied `herdr.ts`).
- Sizes follow UI.md "Sizes": the view draws for its own terminal, on every resize. Up to 12 rows the header
  is one line, the rule and the blank lines between sections go; up to 6 rows the footer goes too. Under 34
  columns the help puts each key above its text. Header, placeholder, confirm question and hints never wrap:
  each has wordings from long to short (`stacks  5 running  19.1G`, `stacks  5 · 19.1G`, `stacks  19.1G`,
  `stacks`). The help scrolls. Rows have no nesting, so the one-column indent rule has nothing to act on.
  A test renders a grid from 16x4 to 120x40 in every state and checks no line is wider than the screen.
- Header: `stacks` and the one number that matters, total memory in use: `stacks  3 running  9.2G`. Line 2
  shows the docker age only when `docker.stale` is true (`docker 2min ago`), or the first error in red; on a
  short screen they shrink to `2min ago` or a red `✗` at the end of the one header line.
- No input box, so the list has focus when the panel opens.
- Sections, in this order:
  - `orphans`: stacks whose users are all gone. Selection starts here when there are any.
  - `in use`: stacks with at least one live (or unknown) user.
  - `kept`: orphans I chose to keep for this start. Folded by default (already decided).
  - `unattributed`: no recorded user. Dimmed (not certain), folded by default.
  - `stopped`: nothing running. Dimmed, folded by default, no actions.
  Empty sections are not shown and take no rows, on any screen.
- Row, line 1: state marker, project name, memory, uptime (`invoicing-e2e  4.1G  2h`). For the selected row
  only: container count, working dir, and users as pane labels with their agent status.
- Row keys, in footer order:
  - `Enter` go to the first live user's pane (main action; on an orphan it does nothing and says so)
  - `s` stop (`docker compose stop`, reversible, no question)
  - `d` down (removes containers, asks once; never passes `-v`)
  - `x` keep: no orphan for this stack start
  - `S`, `X` the same for all orphans (`S` asks once)
- `Esc` goes back to the pane I came from and changes nothing, so ignoring an orphan keeps it running.
- Stop and down are async: the row shows `⟳` at once and resolves in place. A failure shows `✗` and the
  first line of docker's error on the selected row.
- Watches by reading docker every 3 seconds while running (the view refreshes the cache itself); `r`
  refreshes now.
- Notifications from the hooks start with `stacks:` and use the same wording rules.
- Plain `node` everywhere (UI.md, Code): Node 26 is on the system PATH in `/usr/local`, which the herdr server
  uses too. Manifest commands are `["node", "stacks.ts", ...]`; hook commands are
  `node "${CLAUDE_PLUGIN_ROOT}/hooks/<file>.ts" 2>/dev/null || true`.
- Panels share one right column: if another plugin's panel is live in the tab, toggle splits the lowest one
  downward; otherwise the panel opens on the right. herdr 0.9.1 doesn't expose which plugin owns a pane, so
  every panel registers itself in `~/.local/state/herdr-panels/<tab id>.json`. Format and rules are at the
  top of the journal plugin's `herdr.ts`; keep that behaviour unchanged so the panels cooperate.
- `herdr.ts` and `text.ts` are copied from `herdr-plugins/journal/` on branch `auto-journal`.
- Panel-only state (fold state) in `HERDR_PLUGIN_STATE_DIR`, else herdr's own path
  `~/.local/state/herdr/plugins/stacks`; config in `HERDR_PLUGIN_CONFIG_DIR`, else
  `~/.config/herdr/plugins/config/stacks/config.toml`. The usage log, snapshot, marks, docker cache and jobs
  stay in `~/.local/state/herdr-stacks/` because the Claude plugin's hooks write them and have no plugin
  state dir.
- `node stacks.ts --snapshot --width 42 --height 40` prints one frame of the live state;
  `--fixture [file]` renders a saved state document instead (default: `test/fixtures/state.json`).

Icons, from UI.md plus one of its own. Memory has no icon; sizes are text (`512M`, `4.1G`).

| Meaning | unicode | nerd | ascii | Where |
|---|---|---|---|---|
| up, in use | `●` | `\uf111` | `+` | in-use rows, `in use` section |
| stopped | `○` | `\uf10c` | `o` | stopped rows and section |
| orphan, needs me | `◆` | `\uf071` | `!!` | orphan rows and section |
| kept | `✓` | as UI.md `ok` | as UI.md `ok` | `kept` section |
| unknown owner | `◌` | `\uf128` | `.` | `unattributed` section (stacks' own; not the journal's gap icon `░`, which means missing time) |
| in progress | `⟳` | as UI.md | as UI.md | stop or down running on this row |
| failed | `✗` | as UI.md | as UI.md | stop or down failed, docker error |

## Repo layout

```
plugins/herdr-tidy/
  .claude-plugin/plugin.json
  hooks/hooks.json               UserPromptSubmit, PostToolUse (Bash), Stop, SessionEnd
  hooks/guard.ts                 in herdr + interactive + top-level check
  hooks/naming.ts                slug and default-label rules (pure)
  hooks/tidy.ts                  first-prompt naming
  hooks/stacks-record.ts         gate, then the detached snapshot diff and usage log
  hooks/orphan-check.ts          throttle, then the detached liveness check and notification
  lib/format.ts                  identical copy of the contract
  lib/docker.ts                  identical copy
  lib/host.ts                    identical copy
herdr-plugins/stacks/
  herdr-plugin.toml
  stacks.ts                      entry: view, --toggle, --snapshot, the CLI, --refresh and --job (internal)
  app.ts                         backend: state document, cache use, actions, jobs
  json.ts                        the CLI envelope
  view.ts                        pure rendering and keys: state in, lines out
  format.ts                      contract: paths, usage log, snapshot diff, user and orphan rules, marks, cache, jobs
  docker.ts                      Engine API reads, cache refresh, compose stop/down
  host.ts                        the herdr calls: liveness, notify, pane/tab/workspace lookups and renames
  text.ts, herdr.ts              copied from herdr-plugins/journal
  demo.sh                        the panel on a pretend machine; sizes; reset; clean
  demo/fake.ts, demo/setup.ts    the demo's fake docker (Engine API, compose stop/down) and herdr pane list
  test/                          node --test; fakes for docker (socket), herdr and the cgroup files
tests/herdr-tidy/                hook tests
specs/herdr-tidy.md              this file
.claude-plugin/marketplace.json  new entry for herdr-tidy
```

## Risks I accepted

- **Mis-credited stacks.** Two sessions starting stacks within the same seconds can each get the other's.
  The view shows both as users at worst.
- **Background starts.** A stack started by a Bash call with `run_in_background` comes up after its
  `PostToolUse`, so it's credited to whichever gated call sees it first, possibly another session's.
- **Names from the first prompt's topic.** A workspace is named after whatever I asked first, and the name
  doesn't follow when the session drifts. I rename by hand when it matters.
- **Unattributed stacks never get a prompt.** A stack I started in a shell and forgot stays up until I open
  the panel.
- **A hook on every Bash call.** Gated on keywords and duration, so the common case is a process start and
  an exit.
- **Orphans are easy to ignore.** A notification is all I get; nothing opens by itself. The header number
  (memory in use) is there to make a forgotten stack visible the next time I open the panel.
- **Figures a few seconds old.** The panel and the CLI show cached docker data, with its age.
- **The usage log only grows.** One line per gated Bash call that matters; pruning can come later.
- **Restart of the oldest container** moves the stack's start, which drops its users (it becomes
  unattributed, not an orphan: no false prompt).

## Verified on this machine (2026-12-20)

- `PostToolUse` input carries `tool_input.command` and `duration_ms` (Claude Code 2.1.353, headless run with a
  logging hook). No `PreToolUse` timestamp needed.
- `SessionEnd` input carries `reason`; a headless run ends with `"other"`.
- Cost of docker: see Timing above. Well over 200 ms, so the snapshot diff runs detached and `state` reads a
  cache.
- Docker works from a bare environment (`env -i HOME PATH=/usr/bin:/bin`, stdin closed): checked by Ewout.
- `docker compose -p <name> stop` and `down` work by project name from any folder, without the compose files
  (throwaway project).
- `docker compose ls --all` lists exited stacks (`customer`, `doubledxmlid` here); they are shown as stopped.
- herdr 0.9.1 CLI: `herdr pane list` and `pane get` return `{id, result}` with panes carrying `pane_id`,
  `label`, `agent` (absent once the agent left), `agent_status`, `agent_session.value` (the Claude session
  id), `cwd`, `tab_id`, `workspace_id`, `terminal_title_stripped`. A shell pane's title is `user@host: path`;
  Claude's title arrives without its status glyph. `tab get` has `label` and `pane_count`; `workspace get` has
  `label`. Renames: `herdr pane rename <id> <label>`, `tab rename <id> <label>`,
  `workspace rename <id> <label>`. Notifications: `herdr notification show <title> --body <text>`.
- In a throwaway herdr 0.9.1 (own tmux server, temp HOME, session `htidytest`, socket under the temp HOME, no
  inherited `HERDR_*` variables; checked before the first mutating call), on 2026-12-20, with `demo.sh`:
  - the panel opens on the right at 42 columns on a 120-column window; on a 100-column window (75 for panes,
    under 82) it opens zoomed;
  - `stacks.toggle` on an open, unfocused panel in a narrow tab focuses and zooms it; `Esc` unzooms and
    focuses the pane I came from; toggle twice closes it;
  - the view redraws on every resize: 72x28 zoomed, 58x10 (one header line), 43x6 (no footer), 34x3; help
    scrolls at 38x10 with the key above its text;
  - `enter` on the in-use row focuses its user's pane; `d` asks, `y` removes (pretend stack), `s` stops;
    the row shows `⟳` and resolves in place;
  - `demo.sh clean` closes the panel, unlinks the plugin, stops the fake docker and removes everything it
    created (plugin state and config dirs, the tab's shared registry file, `plugins.json` when it held only
    this plugin); afterwards no file under the temp HOME is new apart from herdr's own session files.
  - The plain view (no herdr) in a tmux pty: same keys, `d` then `y` removed a pretend stack.
- cgroup v2 with the systemd driver: `/sys/fs/cgroup/system.slice/docker-<id>.scope/memory.current` is
  readable without root.

## Unverified

- `SessionEnd` `reason` values for `/clear` and resume in an interactive session (docs say `clear`; not run).
- `herdr notification show` from a detached hook script without a focused client, and how long it stays
  visible (not run, to keep the live herdr untouched).
- When `terminal_title_stripped` switches from the shell prompt to Claude's title while Claude starts, and
  whether it's set before the first response finishes (not observed on a fresh pane).
- Whether `agent_session.value` survives `herdr pane move` (no pane was moved).
- The panel in the live herdr, next to the journal panel (shared right column with a real second plugin):
  only checked in the throwaway instance, with stacks as the only plugin.
- herdr's mobile layout on a real phone attach: the throwaway window was resized, not attached from a phone.
- The hooks inside a live Claude session: tested as real processes with JSON on stdin against fake herdr and
  docker, not installed.
- Key-bound plugin actions: my herdr is 0.9.1, checked against the 0.9.5 docs for the journal plugin. Same
  caveat applies here.
