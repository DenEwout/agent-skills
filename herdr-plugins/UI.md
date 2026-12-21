# UI guide for my herdr plugins

Every herdr plugin of mine should look and behave the same, so one set of habits works everywhere. The
reference implementation is `herdr-plugins/journal/` (`text.ts`, `view.ts`, `herdr.ts`). Plugins install from
their own subfolder, so copy what you need from it; don't import across plugins.

## Layers

Every plugin separates its logic from its terminal code:

1. **Backend**: all logic and all writes, plus a JSON CLI. No UI code, no terminal, no herdr calls.
   - `<entry>.ts state --json` returns everything a view shows:
     `{ "v": 1, ...header fields, "sections": [ { "id", "title", "count", "items": [ { "id", "status",
     "actions": [...] , ... } ] } ] }`. Item ids are stable between calls. `actions` lists what is possible on
     that item right now.
   - One subcommand per action (`confirm <id> --json`). Each returns `{ "v": 1, "ok", "message", "state" }`.
     Exit code 0 when ok, 1 when not, 2 on a usage error.
   - The CLI never asks for confirmation; the front end does.
   - It works when another program calls it without a terminal: JSON only on stdout, nothing on stderr when
     ok, never a prompt, stdin closed. `state` answers within 1 second; slow sources (`docker stats`, a network
     call) are cached by the backend and returned with their age.
   - A tool that takes its credentials from the interactive shell's environment (bkt: `BKT_TOKEN` from
     `~/.config/bkt/env`) gets its env file sourced by the backend, in the one place that spawns it, with
     stdin closed so it can never prompt. Never print or log the value.
2. **Terminal view**: the panel. Calls the same functions as the CLI, so the two can't drift. It is a
   standalone terminal program first: `node <entry>.ts` works in any terminal at any size, with the scope
   taken from the working directory.
3. **herdr layer** (manifest, `herdr.ts`, toggle, panel registry): the only part that may call herdr. Outside
   the herdr TUI it is skipped: `Esc` does nothing and the footer doesn't offer it.

Terminal rules for the view:

- Assume only what every emulator has: plain CSI key sequences, no mouse needed, 16 colours, no images.
  OSC 8 and OSC 52 are extras that may be ignored, so always also print the URL as text.
- Size: any, from a phone to a zoomed pane. The rules are in Sizes below.
- Icons: three sets, `unicode` (default), `nerd`, and `ascii` for terminals or fonts that draw the Unicode
  set badly. Every icon needs an ASCII form.

The Herdr desktop app is not a target. I tried (native mods, `hc` terminals) and dropped it as too much work
for now. A plugin's view still runs in one of its terminals like in any other, nothing more.

herdr facts worth knowing:

- `[[startup]]` in a manifest runs only when the herdr server starts, not on link or enable. Start background
  jobs lazily from the view.
- `herdr worktree` makes one workspace per worktree. A plugin that wants several worktrees in one workspace
  uses plain `git worktree`.

## Surface


- A plugin's main view is a **right side panel**: a normal herdr pane, split to the right of the rightmost
  pane, 42 columns wide by default. No popups for anything you look at more than once.
- Layout follows the pane's own size (Sizes below). Wrap text; never cut content silently.
- A tab too narrow for a side panel (less than the panel's width plus 40 columns, such as a phone or a small
  window) gets the panel **zoomed** instead: open the split as usual, then `pane.zoom` it. Toggling to an
  open panel in such a tab zooms it too. Esc unzooms before it focuses the pane you came from. Checked on
  herdr 0.9.1.
- One action per plugin, `<plugin>.toggle`, bound to one key:
  - no panel in this tab: open it and focus it
  - panel open, not focused: focus it
  - panel focused: close it and return to the previous pane
- The panel remembers the pane you came from. Stale pane ids (closed by hand) are detected and the panel
  reopens.
- Panels share one right column. If another plugin's panel is already open in the tab, a new panel opens
  below it (split down), not beside it. herdr 0.9.1 doesn't tell which plugin owns a pane, so every panel
  registers itself in `~/.local/state/herdr-panels/<tab id>.json`. The format and rules are at the top of
  `herdr-plugins/journal/herdr.ts`; copy that file as is.
- The toggle action runs `sh toggle.sh`: the native toggle in `herdr-plugins/panel-toggle/` when it has been
  built, else `toggle()` in `herdr.ts`. Both must do the same; `panel-toggle/test/parity.test.ts` checks it.
- `toggle` is the only action that opens or focuses anything. A plugin may have more actions for background
  state (`pause`, `resume`, `refresh`); they change state and notify, nothing else.
- A popup is allowed only where I chose one for that plugin: a list you open, act on and close. In a popup
  `Esc` closes, since there is nothing to go back to. Everything else in this guide still applies.
- Hooks and background jobs never open or focus a pane, also not when they need an answer. They send a herdr
  notification; the panel then shows the pending items in its first section with the selection on them.
- A plugin with nothing to look at (pure hooks, a key promoter) has no panel at all and follows only the
  notification, wording and icon rules.

## Sizes

A view draws for the size of its own terminal, read at start and on every resize. It never asks herdr how
big the tab is and never assumes the 42 columns it was opened with: the user can drag the split, zoom the
pane, or attach from a phone.

| Size | What changes |
|---|---|
| 13 rows or more | The full frame: two header lines, input, rule, sections, footer. |
| 7 to 12 rows | Header on one line (title, date, the one number that matters), no rule. |
| 6 rows or fewer | No footer either. Keys still work; `?` still lists them. |
| 34 columns or more | Normal wording, two columns of indent per nesting level. |
| under 34 columns | Shorter wording, one column of indent per level, help with the key above its text. |
| over 80 columns | Content uses the full width: rules, the selection block and right-aligned text reach the right edge; body text wraps at the pane width. |

- Header, placeholder and hints never wrap. Give each a list of wordings from long to short and show the
  first that fits; clip only the shortest. Body text wraps.
- Hints drop from the end when they don't fit; `? keys` goes last and stays.
- Everything that can be longer than the screen scrolls, the help included.
- Nothing may be wider than the terminal, down to 16 columns and 4 rows. Test a grid of sizes with the
  `--snapshot --width N --height M` flag: every line fits, the title is on line 1.
- A resize redraws from a clean screen and keeps the selection in view.

## Keys

The same key does the same thing in every panel.

| Key | Does |
|---|---|
| `Esc` | back to the pane you came from; the panel stays open |
| `q`, `Ctrl-C` | close the panel (`q` only from the list; in the input box it types) |
| `j` `k`, arrows | move the selection |
| `g` `G` | first, last row |
| `PgUp` `PgDn` | scroll |
| `Enter` | the main action of the selected row |
| `Space` | fold or unfold the section the selection is in |
| `Tab`, `i` | to the input box; in a panel without one, `Tab` may go to the next section or stay unbound |
| `o` | open the selected thing outside herdr (PR, URL) |
| `[` `]` | previous, next (day, page, PR: whatever the panel pages through) |
| `t` | back to the current one (today, the first page) |
| `r` | refresh now |
| `?` | all keys |

- If the panel has an input box, it sits on top and has focus when the panel opens. Typing never triggers
  an action; `Tab` or `Down` moves to the list.
- Row-specific actions use single letters and are listed in the footer. Destructive ones ask once.
  The letters in the table above are taken; pick others (`s`, `d`, `x`, `a`, `c`...).
- Capital letter = the same action on everything in the section (`c` confirm one, `C` confirm all).
- A main action that isn't available on the selected row does nothing and says why in the footer line.
- `o` on a machine without a display: print the URL as an OSC 8 link and copy it with OSC 52.
- Key names in hints, help and docs use herdr's config syntax: `prefix+j`, `ctrl+b`.

## Layout

Top to bottom, always in this order:

1. **Header**, one or two lines: what this is and its scope, then the one number that matters. A panel with
   a background job shows its state at the end of line 2: `polled 2min ago`, or the last error in red.
2. **Input box**, if any, with a `›` prompt and a placeholder that shows what to type.
3. A rule (`─`).
4. **Sections**. Every section header has the same shape: fold marker, icon, title, summary.
   `▾ ◷ Time  3h15 ~2h15`
5. **Footer**, one line: key hints for the selected row, always in the same order (main action first, `? keys`
   last). At narrow widths hints drop from the end, `? keys` stays. While the input box has focus there is no
   `? keys`, because `?` types there.

Rows:

- A three-column gutter left of every row: selection bar `▌`, the row's marker (bullet, checkbox, `~`), a
  space. Text starts in column 3 in every section. Nested rows indent two columns per level.
- Rows that need more than one line put the key facts on line 1 and wrap the description below, indented to
  the text column.
- Detail that is only sometimes needed shows for the selected row only.
- Markdown is rendered, not shown raw: `[[Page]]` as Page, backticks dropped, `- [ ]` as a checkbox icon.

## Colour and state

- Only the terminal's 16 ANSI colours and the default foreground and background, so the panel follows the
  herdr theme. No 256-colour or RGB values.
- One accent colour: cyan. Used for the selection bar, links and the prompt. Red only for failures.
- Status colours, where a row has a status: cyan while it runs, yellow when it waits (queued, or it asks
  something), green when it is done, red when it failed. The colour is on the marker and the status word;
  the rest of the line stays plain.
- Animation only for work in progress: a one-character spinner as the row's marker (and elapsed seconds
  next to the status). Nothing moves when nothing runs, and no row flashes.
- Never show a failure for something that isn't known yet: a state that hasn't been fetched is drawn as its
  last known one, not as an error.
- Selection: cyan `▌` in the gutter plus reverse video on the row. Same for every row type.
- Dim = not yours yet or not certain (estimated, pending, stale). Normal = confirmed. `~` prefixes an
  estimated value.

## Icons

Unicode by default, because it renders in any font. `icons = "nerd"` in the plugin's `config.toml` (in
`HERDR_PLUGIN_CONFIG_DIR`) switches to Nerd Font glyphs. Use these for these meanings and add new ones to this
table rather than reusing one for something else.

| Meaning | Unicode | Meaning | Unicode |
|---|---|---|---|
| section open | `▾` | section closed | `▸` |
| open task | `☐` | done | `☑` |
| ok, confirmed | `✓` | failed | `✗` |
| running, pending | `⟳` | estimated | `~` |
| time | `◷` | notes, text | `✎` |
| gap, missing | `░` | input prompt | `›` |
| earlier, back, past | `◂` | later, forward | `▹` |
| up, live | `●` | stopped, off | `○` |
| needs you | `◆` | queued | `◦` |
| again, re-run | `↻` | paused | `‖` |
| mention | `@` | list bullet | `•` |
| count of parts | `·4` | review request | `⚑` |
| branch, my PR | `⑂` | | |

`⟳` means an action is in progress on that row, not that a thing is up; use `●` for that. Stale rows are
dim, they get no icon of their own. Keys are written as text (`prefix+j`), not with a keyboard glyph.

Count wide glyphs as two columns when laying out.

## Wording

- Short, lowercase, no trailing period: `2 open`, `nothing logged yet today`.
- Empty and error states say what is wrong and what to do, in one or two lines.
- Durations as `45min`, `2h`, `1h30`. Dates as `Sun 20 Dec`, with `today` or `yesterday` when it applies.
- Sizes as `512M`, `4.1G`.
- Notifications: title is `<plugin>: <what happened>`, body is the detail or the key to press. herdr cuts
  titles at 80 and bodies at 240 characters and rate-limits, so one notification per event.

## Behaviour

- The panel watches its data and redraws by itself. No manual refresh needed for normal use.
- Slow work (a `claude -p` run, a network call) is async: the row shows `⟳` at once and resolves in place.
  A failure keeps what the user typed.
- Writes to files go through a temp file and rename, and only if the file is unchanged since it was read.
- Outside herdr `HERDR_PLUGIN_CONFIG_DIR` is not set. Fall back to herdr's own path,
  `$XDG_CONFIG_HOME/herdr/plugins/config/<id>/config.toml`, so the CLI and the view read the
  same config. Never fall back to defaults silently.
- Config lives in `HERDR_PLUGIN_CONFIG_DIR/config.toml`, panel-only state (folds, panel registry) in
  `HERDR_PLUGIN_STATE_DIR`. Data that Claude Code hooks write and the panel reads goes in
  `~/.local/state/<plugin>/`, because hooks don't get the herdr plugin variables.

## Code

- Node running TypeScript directly (23.6 or newer), no dependencies, no build step.
- Manifests and hooks call plain `node`. It has to be 23.6 or newer on the system PATH, because the herdr
  server doesn't use the shell's PATH (mise, nvm). On this machine that is Node 26 in `/usr/local`.
  Hook commands end in `2>/dev/null || true`, so a missing or old Node never disturbs a session.
- Third-party plugins I only install are left as they are.
- Rendering is pure: state in, lines out. Terminal I/O lives in a separate file.
- Run tests with `HERDR_SOCKET_PATH` unset, so nothing reaches the live herdr server.
- `node <entry>.ts --snapshot --width 42 --height 40` prints one plain-text frame, so the UI can be reviewed
  and tested without a terminal.
