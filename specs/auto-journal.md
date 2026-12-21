# Auto-journal: spec

Status: design agreed in a sparring session on 2026-12-20. Journaler, hooks and skill changes built on branch
`auto-journal-journaler`; see "Implementation notes" for where the build refines the design.

## Goal

The daily log that `/journal` produces should fill itself while I work with agents in herdr, including a
usable estimate of billable time, and be readable and writable from a herdr side panel on one shortcut.

Today `/journal` only runs when asked, only knows the current session, and asks for confirmation. Result:
it rarely gets used.

## Decisions

| # | Decision | Choice |
|---|---|---|
| 1 | Who writes the daily note | A headless journaler with full autonomy. No confirmation step, no separate agent section. |
| 2 | Trigger | `Stop` hook, debounced to at most one journaler run per scope per 15 minutes. |
| 3 | Model | Sonnet. |
| 4 | Which sessions count | Top-level sessions inside Herdr: the herdr TUI (`HERDR_ENV=1`) or the Herdr desktop app (`HC_TERMINAL_ID` set). No subagents, no headless runs. |
| 5 | Time numbers | The day is a grid of 15-minute slots. A script marks slots as worked; Sonnet assigns worked slots to tickets or tasks. |
| 6 | Parallel work | The journaler sees all sessions of the scope, so overlapping agents aren't counted twice. |
| 7 | Gaps | One empty slot between two worked slots bridges. Two or more empty slots in a row are shown as an unaccounted gap. |
| 8 | Protecting my own lines | The journaler owns only lines it marked. Unmarked lines are mine and untouchable. |
| 9 | Notes vs time | One file, two passes: a time pass and a notes pass. |
| 10 | Agent tasks | Only explicit tasks for me, the human. |
| 11 | Viewer | Custom TUI as a herdr right side panel, toggled by one shortcut, focus in the input box. (Was a popup in the first build.) |
| 12 | Input box | Always forwards to headless `/journal`, asynchronously. |
| 13 | Scope shown | The scope of the herdr workspace, via the map in `~/.claude/docs/context.md`. |
| 14 | Repo | Everything in this repo. |
| 15 | Build order | Journaler and popup in parallel, two workers in separate worktrees. |
| 16 | Reviewing estimates | Past slots freeze. Estimates are confirmed or adjusted in the popup; Total splits confirmed from estimated. |

## Architecture

```
 Claude Code session (top-level, in herdr)
   UserPromptSubmit hook ─┐
   Stop hook ─────────────┼─► activity log (jsonl, local, no LLM)
                          │
                          └─► debounce check ─► journaler (one per scope, flock)
                                                   │  reads: activity of ALL sessions in scope,
                                                   │         transcript deltas, today's note
                                                   │  claude -p, Sonnet
                                                   ▼
                                    <vault>/Journal/<date>-daily.md
                                                   ▲
 herdr panel (TUI) ── reads + watches ─────────────┘
   input box ──► claude -p "/journal <text>" (async)
```

Three parts:

1. **Activity hooks** (Claude Code plugin, this repo). Cheap, deterministic, no LLM.
2. **Journaler** (script in the same plugin). The only automatic writer of the daily note.
3. **Herdr plugin** (subfolder of this repo). Viewer and input.

### 1. Activity hooks

- `UserPromptSubmit`: append `{ts, session_id, cwd, branch, event: "prompt"}`.
- `Stop`: append `{ts, session_id, cwd, branch, transcript_path, event: "stop"}`, then run the debounce check.
- Exit immediately, doing nothing, when: neither `HERDR_ENV=1` nor `HC_TERMINAL_ID` is set, the run is headless, or `AUTO_JOURNAL_SKIP=1`
  is set (the journaler and the input box set this so they never log themselves).
- Subagents fire `SubagentStop`, not `Stop`, so they're excluded by not registering it.
- Log location: `~/.local/state/auto-journal/<scope>/<date>.jsonl`. Outside the vault, so Obsidian sync
  doesn't churn.
- Scope: derived from `cwd` with `~/.config/auto-journal/scopes.json`. No scope, no logging.
- The prompt timestamps are the attention signal: they show which pane I was steering and when.

### 2. Journaler

- Debounce: `Stop` starts the journaler only if the last run for this scope finished 15 or more minutes ago.
  A `flock` per scope guarantees one writer. The hook starts it detached and returns at once.
- Input to Sonnet:
  - the slot grid for today (see below), with the sessions that had prompts in each worked slot
  - per session: repo, branch (ticket key if the branch has one), and the transcript since the last run
  - today's note as it is now
- Two passes, one file:
  - **Time pass**: assign each open worked slot to one ticket or task, then merge slots into entries. A slot
    is assigned once, so parallel sessions can't add up. Recompute `**Total**`.
  - **Notes pass**: findings, decisions, blockers, people. Brief. Follows the existing Notes conventions.
- Tasks: a `- [ ]` only for something explicitly left for me to do. No suggestions, no agent follow-ups.
- Day boundary: a session spanning midnight contributes to each day's note separately.
- Final run: `SessionEnd` triggers a run that ignores the debounce.

### Slot grid and review

The unit of time is a 15-minute slot on the clock (09:00, 09:15, ...), matching how I log by hand.

- A slot is **worked** if a prompt from any session in the scope falls in it. A single empty slot between two
  worked slots also counts as worked (reading output, thinking).
- Two or more empty slots in a row are an **unaccounted gap**. The journaler never fills gaps.
- A slot is **open** while it's the current slot or the one before it. Older slots are **frozen**: their
  assignment is final for the journaler, so a number I saw at 11:00 is the same at 17:00.
- Durations are always a whole number of slots. Sonnet decides which ticket or task a slot belongs to, not
  how long anything took.
- Estimated entries keep their clock ranges in the text: `[duration:: 1h30] [ticket:: BILLING-2881] —
  09:00-10:30 migration bug fix ^auto-a1b2`.
- Confirming an entry strips its marker, which makes it mine. Slots covered by a confirmed entry are never
  reassigned.
- `**Total: 6h15** (4h confirmed, ~2h15 estimated)`. The script computes it from the markers. A Dataview
  query can list days that still have estimates before invoicing.

### Ownership marker

Every line the journaler writes ends with an Obsidian block id: `^auto-<short id>`.

- The journaler may rewrite, merge or delete marked lines only.
- Unmarked lines are mine: typed in Obsidian or dictated through the input box. Never changed.
- Deleting the marker in Obsidian adopts the line.
- Enforced in code, not in the prompt: the script diffs Sonnet's output against the current file and rejects
  the write if any unmarked line changed.
- `**Total**` and the `## Open todos` Dataview block are structural and handled by the script.

### 3. Herdr plugin

Revised after the first build: a right side panel instead of a popup, so the note can stay visible next to
the agents and the UI reads the same everywhere.

- Location: `herdr-plugins/journal/`, installed with
  `herdr plugin install DenEwout/agent-skills/herdr-plugins/journal --ref <tag>`.
- **Panel.** A normal herdr pane, split to the right of the tab's rightmost pane, about 42 columns (`width`
  in the plugin config). The layout is designed for 34 to 60 columns: text wraps, nothing is cut off. It
  follows `herdr-plugins/UI.md`; when another plugin's panel is open in the tab, it opens below that one
  (shared registry in `~/.local/state/herdr-panels/<tab id>.json`). Commands call plain `node`, which has to be
  23.6 or newer on the herdr server's PATH.
- **One key, `journal.toggle`.** No panel in this tab: open it and focus its input. Open but not focused:
  focus it, cursor in the input. Focused: close it and focus the pane I came from. The panel's pane id is
  kept per tab in the plugin state dir; a pane closed by hand is detected and the next toggle reopens.
  Esc inside the panel returns to the previous pane and leaves the panel open. Ctrl-C, or q in the note,
  closes it. `r` refreshes.
- **Visual grammar.** Header: scope, day (today, yesterday, n days ago) and Total with the confirmed and
  estimated split; another day than today is a reverse-video line led by `◂`. Then the input box. Then the
  sections, all with the same header: fold chevron, icon, title as in the file, count or total
  (`Time 6h15 ~2h15`, `Open todos 4 · all days`). A two-column gutter (selection bar, marker) so text starts
  in the same column in every section. One selection style for every row (cyan bar plus reverse video);
  cyan only for the bar, links and the prompt; estimated = dim with `~`, confirmed = normal. Only the
  terminal's 16 colours and default fg/bg. Time entries take two lines: duration, ticket, clock range (or
  span and count for several ranges, the full list on the selected entry); then the description. Markdown
  is rendered: wiki links, code, nested bullets, checkboxes. Tasks in Notes check off like Open todos.
- **Keys.** The input has focus; typing never triggers anything. Tab (or i) switches to the note. Enter is
  the primary action on every row: fold a section, confirm an estimate, fill a gap, check off a todo.
  Space folds the section the selection is in. `c`, `+`/`-` (one slot, also confirms) and `C` (whole day)
  on time entries. `[` / `]` move a day, `t` returns to today; input lines always go to today. The footer
  shows the keys for the selected row in a fixed order, in herdr key syntax; a main action that isn't
  available says why. `?` lists all keys.
- **Icons.** Plain Unicode by default (`▸ ▾ ◷ ✎ ☐ ░ ~ ⟳ ✗`), Nerd Font glyphs with `icons = "nerd"`, plain
  ASCII with `icons = "ascii"` (`v > [ ] [x] * ~ # ... !`). Markers are padded to the widest marker of the
  set, so text lines up in all three. Layout counts display width, so wide glyphs (CJK, emoji) don't break
  alignment.
- **Standalone.** The view is a complete program in any terminal; herdr calls
  live in `herdr.ts` and only load in the herdr TUI. Outside it, Esc does nothing and isn't offered, and
  q / Ctrl-C end the process. State and config fall back to herdr's own paths for the plugin
  (`~/.local/state/herdr/plugins/journal`, `~/.config/herdr/plugins/config/journal`), so every host shares
  one config and one set of input runs. Responsive (UI.md, Sizes): one header line and no rule up to 12 rows,
  no footer up to 6, shorter wording under 34 columns, content capped at an 80-column block beyond 80; in a
  herdr tab too narrow for a side panel it opens zoomed; resize redraws from a clean screen. Plain CSI/SS3 keys, bracketed
  paste, 16 colours, no mouse, no kitty keyboard protocol; every exit path (also SIGTERM and SIGHUP)
  restores the screen.
- **CLI for programs without a terminal.** `journal.ts state --json` and the actions `confirm`, `adjust`,
  `confirm-day`, `check`, `add` (each `--json`, replying `{v: 1, ok, message, state}`; exit 0 ok, 1 refused,
  2 usage), in the envelope the other plugins' CLIs use: top-level header fields and
  `sections[{id, title, count, items[{id, status, actions, ...}]}]` with stable section ids `notes`, `time`,
  `todos`. Item ids hash the source line. The terminal view and the CLI share `app.ts`, so they can't drift.
  Called with a bare environment (no `HERDR_*`, PATH `/usr/bin:/bin`, cwd `/`, stdin closed) it prints JSON
  only, nothing on stderr, and never prompts.
- Collapse state persists per scope. The note, the other days and the activity log are watched.
- Unaccounted gaps appear as rows in Time; Enter prefills the input with the clock range.
- Todos: the `Open todos` Dataview query is resolved by scanning the scope's `Journal/` folder. Checking one
  off writes `- [x] … ✅ <date>` into the file that holds it, stripping an `^auto-` marker.
- All edits are plain file writes, refused when the file changed since it was read.
- Input: Enter clears the box, shows the line as sending, and spawns
  `AUTO_JOURNAL_SKIP=1 claude -p "/journal <scope> <text>"`, detached. It resolves when the run exits;
  failure keeps the text so Up can resend it.
- Empty and error states say what to do in a line or two: no scopes.json, no note yet, no activity log,
  claude missing.
- `node journal.ts --snapshot --width N --height M [--focus note]` prints one plain-text frame, for review
  without a terminal.
- Stack: Node 24 running TypeScript directly (type stripping), no dependencies, no build step. Raw-mode ANSI
  TUI.
- herdr 0.9.1 limits: a plugin pane can only split a pane, not the whole tab, so with a stacked right column
  the panel is as tall as the pane it splits. Focus by pane id (`pane.focus`) and the split ratio
  (`layout.set_split_ratio`) are socket-only; the plugin talks to `HERDR_SOCKET_PATH` directly for those.

## Changes to the `/journal` skill

- Drop "draft, don't write blind": inferred entries are written directly.
- Document the `^auto-` marker and the ownership rule. Interactive `/journal` output that I dictated is
  unmarked; anything it inferred is marked.
- With no arguments, `/journal` uses the scope's activity log, not just the current session.
- The time conventions (inline `[duration::]`, `[ticket::]`, 15-minute slots) stay. `Total` gains the
  confirmed/estimated split.

## Repo layout

```
plugins/beta/
  skills/journal/SKILL.md        changed
  hooks/hooks.json               UserPromptSubmit, Stop, SessionEnd
  hooks/activity.ts              append to the activity log, debounce check
  journaler/run.ts               timeline, claude -p, marker check, write
  journaler/format.ts            the contract
herdr-plugins/journal/
  herdr-plugin.toml
  journal.ts                     TUI, --snapshot, CLI entry
  app.ts, json.ts                shared session and actions; the JSON CLI
  format.ts                      identical copy of the contract
specs/auto-journal.md            this file
```

The contract between the two sides is `format.ts`: scopes config, activity log schema, slot grid, marker,
time entry format, Total, and the ownership check. Each plugin installs from its own subfolder, so the file
exists twice and must stay byte-identical. A test compares them.

Scopes are configured in `~/.config/auto-journal/scopes.json` (code dirs, vault, journal folder per scope).
Code can't read the prose map in `context.md` reliably.

## Risks I accepted

- **Unreviewed billable numbers.** Until I confirm them, time entries are estimates. `Total` shows the split,
  so an unreviewed day is visible in the popup and in Obsidian.
- **Wrong attribution.** Slot counts are computed, but which ticket a slot belongs to is Sonnet's call.
- **Undercounting.** Meetings, calls and long reading are invisible to agents. Gaps of two or more slots are
  surfaced, not filled. `Total` is a floor until I fill them.
- **Standing write access to the vault.** The journaler writes to the `Journal/` folders without asking,
  which is an exception to my "confirm before writing outside the working directory" rule. Limited to those
  folders.
- **Input latency.** Every input line is a headless run of 10 to 30 seconds. Async with a pending state.

## To verify before building

- Verified in the herdr 0.9.5 docs: `[[keys.command]]` with `type = "plugin_action"` binds a key to a plugin
  action. A popup receives all input including Escape and closes when its command exits, so the TUI closes
  itself on Escape.
- My herdr is 0.9.1. Confirm `placement = "popup"` works there, otherwise it needs `herdr update`.
- Hook input and headless detection. Verified on Claude Code 2.1.353 with probe hooks in a `claude -p` run and in
  an interactive session in a pty:
  - `UserPromptSubmit`, `Stop` and `SessionEnd` input all carry `session_id`, `transcript_path` and `cwd` (plus
    `hook_event_name`; `prompt` on UserPromptSubmit, `reason` on SessionEnd).
  - Headless: `CLAUDE_CODE_ENTRYPOINT=sdk-cli` and `CLAUDE_CODE_SESSION_ATTENDED=0` in the hook env. Interactive:
    `cli` and `1`. `HERDR_ENV=1` leaks into headless children started from a herdr pane, so it alone isn't enough.
    `CLAUDE_CODE_CHILD_SESSION=1` was set in both cases, so it's no signal. The hook skips when the entrypoint is set
    and isn't `cli`, or attended is `0`.
- Detached process. Verified: a `Stop` hook with a 3 s timeout that starts `setsid sh -c 'sleep 20; ...'` returns, and
  the child finishes 20 s later, after `claude -p` has exited. The real hook (Node `spawn` with `detached: true`)
  is covered by `tests/auto-journal/activity.test.ts`.
- Plugin loading. Verified with `--plugin-dir`: `hooks/hooks.json` loads, the manifest's `"hooks"` entry naming the
  same file is accepted ("loaded once"), each hook run takes 120 to 220 ms, and an interactive session gets past the
  herdr and headless checks.
- Desktop app (hc). Verified with one `hc run --bg --no-parent` terminal of my own (herdr variables unset inside it,
  probe removed afterwards): the terminal has `HC_TERMINAL_ID` and no `HERDR_ENV`. An interactive Claude session in
  it got past the host and headless checks (stopped at "no scope", as no real config exists). A `claude -p` started
  in it was rejected as headless *after* passing the host check, so `HC_TERMINAL_ID` leaks into headless children
  like `HERDR_ENV` does; the entrypoint/attended check excludes them. Hooks took 100 to 210 ms.
- No Node. The hook commands end in `2>/dev/null || true`, so with a missing or too old `node` the hook exits 0
  with nothing on stdout and the session is not blocked or shown an error; tested in `activity.test.ts`.
- Whether Obsidian keeps `^auto-…` block ids intact on list items with inline Dataview fields.
- Cost of a Sonnet run every 15 minutes per active scope with transcript deltas as input. First data point from the
  end-to-end run: a small delta (one prompt, about 1.3k characters of prompt) cost $0.011 and took 1.6 s of model
  time; a run with 2 sessions and 2 hours of synthetic activity took 9 s in total. Each run logs prompt size and
  cost to `journaler.log`, so real numbers will accumulate there. Transcript deltas are capped at 15k characters per
  session (newest kept); tool results are never sent.

## Implementation notes

Where the build refines or deviates from the design above.

- **One Sonnet call, two passes.** A single `claude -p` call returns JSON with a `time` part and a `notes` part, to
  avoid paying for the transcript deltas twice. The script applies them as two independent passes: a rejected notes
  pass doesn't block the time pass. Call: `claude -p --model sonnet --output-format json --tools "" --strict-mcp-config
  --no-session-persistence --system-prompt <journaler prompt>`, with `AUTO_JOURNAL_SKIP=1`, retried with backoff.
- **Sonnet assigns slots, the script writes entries.** The model returns `{id, ticket, text, slots[]}` per entry.
  The script drops slots that aren't open and worked, gives each slot to the first entry that claims it, and builds
  the lines: duration = slots x 15 min, ranges from the slots, Total from all entries. Existing estimated entries keep
  their `^auto-` id so Obsidian block links stay valid.
- **Frozen means "assigned and old".** A slot is frozen once it's older than the open window *and* belongs to an
  entry. A worked slot that no run has assigned yet (debounce means runs can be 15+ minutes apart) stays assignable
  regardless of age. Slots the model leaves out are logged and retried next run.
- **Skip.** The model may put a slot in `skip` when one of my own entries without a clock range already covers it.
  Skips are kept in `journaler-state.json` (`skipped`, per day) so they aren't asked again.
- **Ownership enforced twice.** The notes pass maps the model's lines back: my lines must come back verbatim, known
  `^auto-` ids are kept, anything else gets a fresh marker. If that would drop or change one of my lines or a checked
  auto task, the notes pass falls back to appending only the new lines. Then the whole file goes through
  `ownershipViolation` before it is written.
- **Write race.** The popup and Obsidian edit the note without the lock. The journaler re-reads the note right before
  writing, re-applies both passes on top of what's there now, runs the ownership check against that current content,
  and renames its temp file only if the note is still unchanged; otherwise it retries (3 times) and then drops the
  write. An entry I confirmed during a run therefore stays mine; its open slots go to a fresh estimated entry.
- **Gaps are not written.** Unaccounted gaps live only in the activity log; the popup computes them with `buildGrid`.
- **Per day.** Each run looks at yesterday and today. Yesterday is processed only if it has activity or transcript
  turns newer than the last run. Transcript turns are split by their timestamp, so a session spanning midnight feeds
  each day's note its own part. A past day is processed as of 23:59, so its last two slots are still open.
- **Nothing new, no call.** Without open worked slots and without new transcript turns, no model call is made; only
  Total is corrected if needed.
- **Offsets advance only on success.** Transcript offsets in `journaler-state.json` move only when every day was
  written, so a failed run loses nothing. `finishedAt` always moves, so failures retry at the next debounce window,
  not on every `Stop`.
- **Lock.** `run.ts` re-executes itself under `flock -n` (`flock -w 600` for `--final`, so the session-end run waits
  for a running one instead of being dropped).
- **Popup input and the skill.** `claude -p "/journal <scope> <text>" --model sonnet --permission-mode acceptEdits`
  with cwd = the vault root works against a temp vault: `/journal` resolves to the plugin skill, the line is written
  unmarked and Total gets the split. The skill takes the scope from its first argument and the vault folder from the
  context map already in context, so it reads nothing outside the vault.
- **Test hooks.** `HOME` moves config and state (format.ts derives them from the home dir), `AUTO_JOURNAL_CLAUDE`
  replaces the `claude` command, `AUTO_JOURNAL_RETRY_WAITS` shortens backoff, `AUTO_JOURNAL_DEBUG=1` makes the hook
  print its decision to stderr (visible with `claude --debug`).

## Out of scope

- Google Calendar as a source for meeting time.
- Editing notes from the TUI. Only time entries can be confirmed or adjusted there.
- Logging factory or other sandboxed agents.
- Sessions outside Herdr (neither the TUI nor the desktop app).
