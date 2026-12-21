# Journal

The daily note for the scope you're working in, with an input box on top: confirm estimated time, fill gaps,
check off todos, log a line through `/journal`. Part of the auto-journal feature; the design is in
[specs/auto-journal.md](../../specs/auto-journal.md). It is the reference implementation of
[the UI guide](../UI.md) for my herdr plugins.

## Where it runs

| Where | How you open it | What you get |
|---|---|---|
| herdr TUI | `prefix+j` (the `journal.toggle` action) | a side panel on the right; `esc` goes back to your pane |
| any other terminal | `node journal.ts` in this folder | the view right there; `q` or `ctrl+c` ends it |

Outside the herdr TUI there is no pane to go back to, so `esc` does nothing there and the footer doesn't offer
it.

The scope comes from the folder: the herdr workspace's, else `AUTO_JOURNAL_CWD`, else where you started it.

### The CLI

The same journal as data, for programs that call it without a terminal. The envelope
and exit codes match the other plugins' CLIs (bkt-pr-reviews):

```sh
journal state --json [--cwd DIR | --scope ID] [--day YYYY-MM-DD]
journal confirm <id> --json          # c
journal adjust <id> +1|-1 --json     # + -
journal confirm-day --json           # C
journal check <id> --json            # enter on a task or todo
journal add "2h ABC-1 review" --json # the input box; returns the run id
```

`state` prints `{ v: 1, cwd, scope, scopes, today, day, dayName, relative, isToday, total, hasNote,
hasActivity, sections, runs, logged, errors }`. `sections` are `{ id, title, count, summary, empty?, items }`
with stable ids `notes`, `time`, `todos` (and `head` for lines above the first section). Every item has `id`,
`section`, `kind` (note, task, entry, gap, todo), `status`, `text` (as shown: links resolved, no markers),
`detail`, `auto` and `actions` (confirm, adjust, check, fill). Entries add `minutes`, `duration`, `ticket`,
`ranges`; todos `day`; gaps `from`, `to` and `fill`, the text that "fill" puts in the input box (done by the
caller). Item ids are a hash of the line, so they survive other lines changing. `logged` lists input runs that
finished since the last call, once. An action prints `{ v, ok, message, state }` (plus `run` for `add`).
Exit code 0 when ok, 1 when refused, 2 on usage errors. Called by another program without a terminal,
even with a bare environment (no `HERDR_*`, PATH `/usr/bin:/bin`, cwd `/`, stdin closed), it prints JSON on
stdout, nothing on stderr, and never prompts. `add` starts claude from `AUTO_JOURNAL_CLAUDE`, else PATH, else `~/.local/bin/claude`
(where the native installer puts it); claude reads its login from `~/.claude`, so it authenticates there
too. Without `--json`, actions print their message and `state` prints indented JSON. The terminal view and the CLI share one implementation (`app.ts`).

## Install in herdr

Needs herdr 0.9.1 or later and Node 23.6 or later (it runs TypeScript directly, no build step, no
dependencies). The `node` on the herdr server's PATH has to be that recent: the server uses the system PATH, not your
shell's, so a Node from mise or nvm alone doesn't count. Check with `env -i PATH=/usr/local/bin:/usr/bin:/bin node --version`.

```sh
herdr plugin install DenEwout/agent-skills/herdr-plugins/journal --ref <tag>
```

Bind one key in `~/.config/herdr/config.toml`:

```toml
[[keys.command]]
key = "prefix+j"
type = "plugin_action"
command = "journal.toggle"
description = "journal panel"
```

`prefix+j` does one of three things:

- no panel in this tab: open it on the right and put the cursor in the input box
- panel open, focus elsewhere: focus it, cursor in the input box
- panel focused: close it and go back to the pane you came from

Panels of my herdr plugins share one right column: if another one is already open in the tab, the journal
opens below it. They find each other through `~/.local/state/herdr-panels/<tab id>.json` (format at the top
of `herdr.ts`), because herdr 0.9.1 doesn't tell which plugin owns a pane.

Scopes come from `~/.config/auto-journal/scopes.json`, the same file the journaler uses:

```json
[{ "scope": "acme", "codeDirs": ["~/code/acme"], "vault": "~/vault",
   "journalDir": "Notes/Work/ACME/Journal", "title": "ACME" }]
```

The panel picks the scope whose code dir contains the workspace's cwd. If none matches it lists the scopes
and you pick one with its number. The pick is remembered per folder (`picked.json` in the plugin's state
dir), so reopening the panel there doesn't ask again; remove the folder's line to pick anew.

## Config

Optional, in `config.toml` in the plugin's config dir: `herdr plugin config-dir journal` prints it inside
herdr. Everywhere else (a plain terminal, the CLI) the journal uses herdr's own paths for the
plugin, so all hosts share one config and one set of input runs: `~/.config/herdr/plugins/config/journal/`
and `~/.local/state/herdr/plugins/journal/` (`XDG_CONFIG_HOME` and `XDG_STATE_HOME` respected).

```toml
icons = "ascii"  # "unicode" (default, any font), "nerd" (needs a Nerd Font) or "ascii" (any terminal)
width = 42       # panel width in herdr, border included; 30 to 120 columns, or a share of the tab: "33%"
```

The `ascii` set uses `v` `>` for folds, `[ ]` `[x]` for tasks, `*` bullets, `~` estimates, `#` gaps, `...`
pending and `!` failed. Its markers are up to three columns wide, so every row's text moves two columns
right; it stays aligned in every set.

## Any terminal

The view only uses what any terminal has: the alternate screen, bracketed paste, 16 colours, and plain CSI
and SS3 keys (both forms of the arrows and home/end; `0x7f` and `0x08` both erase). No mouse, no kitty
keyboard protocol. It adapts to the size it gets (a dragged split, a zoomed pane, a phone): up to 12 rows the header is one
line and the rule goes, up to 6 rows the footer goes too; under 34 columns it uses shorter wording and less
indent; on wider panes the content uses the full width. Running input lines collapse
into one count when they don't fit and a long input shows the lines around the cursor. In a herdr tab
narrower than the panel plus 40 columns, the panel opens zoomed over the tab; `esc` unzooms and goes back. A resize redraws from a clean screen. Every way
out restores the screen and cursor: `q`, `ctrl+c`, SIGTERM, SIGHUP (a closing terminal), the terminal
closing, and a crash.

## Keys

Key names as in herdr's config. The input box has focus when the panel opens, so everything you type goes
there and never triggers an action. `tab` or `down` moves to the list, where single keys act on the selected
row. The bottom line shows the keys for the selected row, main action first; `?` lists them all.

| Key | Does |
|---|---|
| `esc` | herdr TUI: back to the pane you came from; the panel stays open. Elsewhere: nothing |
| `q`, `ctrl+c` | close the panel, or end the view outside herdr (`q` only in the list; in the input it types) |
| `j` `k`, `up` `down` | move |
| `g` `G` | first, last |
| `pageup` `pagedown` | scroll |
| `enter` | the main action of the row: fold a section, confirm an estimate, fill a gap, check off a task; where there is none, the footer says why |
| `space` | fold the section the selected row is in |
| `tab`, `i` | to the input box |
| `[` `]` | previous, next day |
| `t` | back to today |
| `r` | refresh now |
| `?` | all keys |
| `c` | confirm the selected estimate |
| `+` `-` | one 15-minute slot more or less, which also confirms |
| `C` | confirm every estimate of the day |

In the input box: `enter` sends, `up` on an empty box brings back the last failed line, and `left`, `right`,
`home`, `end`, `ctrl+a`, `ctrl+e`, `backspace`, `delete`, `ctrl+w`, `ctrl+u` edit as usual.

## What you see

```
 ACME · Sun 20 Dec · today
 ◷ 3h15 · 1h15 ✓ · ~2h est.
› note, todo or 2h ABC-1 review
──────────────────────────────────────────
 ▾ ✎ Notes  6
 • Standup: Robin is out tomorrow
   • Fix: validationQuery in SQL_DS.xml to
     evict stale connections, PR opened
 ☐ Ask Sam to requeue the failed nightly
   batches in prod (BILLING-2881)

 ▾ ◷ Time  3h15 ~2h  2 ░
 ~ 1h30    BILLING-2881  18:00-21:45 ·4
   Fix stale SQL connections in DOCS
   migration
 ░ 19:15-19:45  30min unaccounted

 ▾ ☐ Open todos  1 · all days
 ☐ Ask Sam to requeue the failed nightly
   batches in prod (BILLING-2881)  20 Dec
```

- Every row has a two-column gutter (selection bar, then the row's marker: `•`, `☐`, `☑`, `~`, `░`, fold
  marker), so text starts in the same column in every section. Nested bullets move two columns per level.
- The header has the scope, the day and the total with its confirmed and estimated parts. Another day than
  today shows as a reverse-video line starting with `◂`.
- Section titles are the ones in the file. Open todos collects every unchecked task in the scope's
  `Journal/` folder, all days, newest first.
- Markdown is rendered: `[[Sam]]` shows as Sam (underlined), `[[Page|alias]]` as alias, backticks are
  dropped, `- [ ]` and `- [x]` show as `☐` and `☑`. The file is never changed by this.
- Lines the journaler wrote (ending in `^auto-…`) are dim and the marker is hidden. Your own lines are normal.
- Time entries: duration, ticket and clock range on line 1, the description below. An entry with several
  ranges shows their span and count (`18:00-21:45 ·4`); select it to see the full list. Estimates are dim
  with `~`.
- Confirming strips the marker, so the entry becomes yours and the journaler leaves it alone. `+` and `-` also
  move the end of the entry's last clock range when the ranges add up to its duration. Every edit rewrites
  `**Total**`.
- Gaps (two or more 15-minute slots without prompts between worked slots, not covered by an entry's clock
  range) show as `░` rows. `enter` puts the range in the input box. Gaps can only be filled for today,
  because the input box always logs to today.
- A task checks off the same way in Notes and in Open todos: `enter` writes `- [x] … ✅ 2026-12-20` into the
  file that holds it. Done tasks are dim and show that date the way todos show theirs.
- Folded sections are remembered per scope. The note, the other days and the activity log are watched, so
  journaler and Obsidian changes show up right away; `r` reloads by hand.
- All edits are plain file writes, refused if the file changed since it was read.
- Colours are the terminal's own 16 plus default foreground and background, so the panel follows the herdr
  theme. Cyan is used for the selection bar, links and the prompt only; red for failures.

## The input box

`enter` runs `AUTO_JOURNAL_SKIP=1 claude -p "/journal <scope> <text>" --model sonnet --permission-mode
acceptEdits` in the scope's vault, detached. The line shows as sending (`⟳`) until the run exits: exit 0
shows `✓ logged: …`, anything else shows `✗` with the reason. `up` on an empty box brings a failed line back.
Runs keep going when you close the panel, and a reopened panel still shows their state.

## Limits on herdr 0.9.1

- herdr can only split a pane, not the whole tab. The first panel opens right of the rightmost pane (the
  tallest one if several touch the right edge), so with a stacked right column it is as tall as that pane.
- The width is set once when the panel opens. Resizing the tab later rescales it like any split. A panel
  opened below another one takes half of that panel's height.

## Development

```sh
node --test 'herdr-plugins/journal/test/*.test.ts'
node herdr-plugins/journal/journal.ts --snapshot --width 42 --height 40 [--icons ascii] [--focus note] [--select N] [--day YYYY-MM-DD]
```

`--snapshot` prints one plain-text frame. To run against a temp vault, point `HOME` at a temp dir with a
`.config/auto-journal/scopes.json` in it, and set `AUTO_JOURNAL_CWD`, `HERDR_PLUGIN_STATE_DIR`,
`HERDR_PLUGIN_CONFIG_DIR` (or leave those two out to use the fallbacks under the temp `HOME`), and optionally `AUTO_JOURNAL_NOW` (ISO time) and `AUTO_JOURNAL_CLAUDE` (a fake
claude). Run the tests with `HERDR_SOCKET_PATH` unset when inside herdr. `test/fixtures/real/` holds a note
and activity log written by the real journaler.

Files: `journal.ts` (entry, terminal I/O), `app.ts` (host, paths, loading a day, the actions; shared by every
front end), `json.ts` (the CLI), `view.ts` (state, rows, render, keys; pure), `model.ts` (note edits, gaps,
todos, runs), `text.ts` (width, wrap, icons, config), `herdr.ts` (socket client, toggle, shared panel
registry; loaded only in the herdr TUI).
`format.ts` is the contract with the journaler and must stay
byte-identical to `plugins/beta/journaler/format.ts`; a test checks it.

## Demo

`sh demo.sh` shows the panel on throwaway data (a vault, scopes and an activity log under
`~/.cache/journal-demo`); your vaults and config are not touched. Inside the herdr TUI it links the plugin
and opens the side panel, elsewhere the view runs in place. `sh demo.sh journaler` does one real journaler
run and prints the diff, `sh demo.sh sizes` prints the view at phone sizes, `sh demo.sh clean` removes
everything again.
