# PR reviews panel for herdr

A view with every Bitbucket Cloud pull request where the ball is in my court, and review sessions queued from
it. It runs in the herdr TUI (right side panel), in the Herdr desktop app (a named `hc` terminal) and in any
plain terminal. The design is in [specs/bkt-pr-reviews.md](../../specs/bkt-pr-reviews.md); the UI follows
`herdr-plugins/UI.md`. The review sessions run the `bkt-pr-review` skill from the `beta` plugin.

## Prerequisites

- One of: herdr 0.9.1 or later (TUI), the Herdr desktop app (`hc`), or just a terminal. Node 23.6 or newer on the system PATH
  (the herdr server ignores the shell's PATH, so mise or nvm alone isn't enough).
- `bkt` 0.31 or later, authenticated against Bitbucket Cloud (`bkt auth status`).
- For the sessions: Claude Code with the `beta` plugin of this marketplace, the `bkt@avivsinai-marketplace`
  plugin, and the Atlassian and claude-artifacts connectors.

## Install

```sh
herdr plugin install DenEwout/agent-skills/herdr-plugins/bkt-pr-reviews --ref <tag>
```

Bind one key in `~/.config/herdr/config.toml`:

```toml
[[keys.command]]
key = "prefix+p"
type = "plugin_action"
command = "bkt-pr-reviews.toggle"
description = "pr reviews panel"
```

The key opens the panel on the right (below another plugin's panel if one is open in the tab), focuses it
when it is open, and closes it when it is focused. In a tab narrower than the panel plus 40 columns (a
phone, a small window) the panel opens zoomed, and toggling to it zooms it; `esc` unzooms and goes back.

## Try it on synthetic data

```sh
sh herdr-plugins/bkt-pr-reviews/demo.sh          # the panel, in herdr as a side panel, elsewhere in place
sh herdr-plugins/bkt-pr-reviews/demo.sh sizes    # snapshots at a few terminal sizes
sh herdr-plugins/bkt-pr-reviews/demo.sh clean    # close it, unlink if the demo linked it, delete its data
```

The demo uses the made-up PRs in `test/sample.ts`, in its own dir (`~/.cache/bkt-pr-reviews-demo`). It
never starts the poller, never calls Bitbucket, never starts review sessions and never runs git; `s`, `S`,
`enter`, `x` and `r` only say what they would do. Inside herdr it links the plugin when it isn't linked yet.
While it stays linked, the startup hook starts the real poller the next time the herdr server starts, so run
`demo.sh clean` afterwards if you don't want that.

Without the herdr TUI, use the launcher:

```sh
ln -s <repo>/herdr-plugins/bkt-pr-reviews/bin/bkt-pr-reviews ~/.local/bin/bkt-pr-reviews
bkt-pr-reviews              # the view, the right way for this host
bkt-pr-reviews --here       # the view in this terminal
bkt-pr-reviews state --json # the JSON CLI (see Command line)
```

| Host | What the launcher does | Review sessions | Enter on a session |
|---|---|---|---|
| herdr TUI (`HERDR_ENV=1`) | invokes the `toggle` action (falls back to the view in place if the plugin isn't installed) | tab in the `reviews` workspace | focuses it |
| Desktop app (`HC_TERMINAL_ID`) | starts or reuses the hc terminal `bkt-pr-reviews`, prints its address | `hc run --bg --name pr-<repo>-<id>` | `hc attach` in the view's terminal, ctrl+\ comes back |
| Plain terminal | runs the view in place | not started: the row and Enter give the command | shows the command |

Sessions start on the host of the view that queued them.

## How it works

- **Poller.** A detached process, started by the plugin's `[[startup]]` hook when the herdr server starts,
  and by the panel when it opens and none is running. One instance (lock file). Every 10 minutes it lists the
  workspace's repos by `updated_on` and re-queries only the ones that changed; once an hour it sweeps every
  repo active in the last 30 days, because comments and reviewer changes don't move a repo's `updated_on`.
  It only ever does GET requests through `bkt api`, counts them per clock hour (default budget 400, half of
  Bitbucket's limit), retries network errors with backoff and stops a poll on 429. A failed poll keeps the
  previous list. It isn't tied to any host: it exits after `idle_minutes` (60) with no open view and no live
  session, and the next view or launcher starts it again.
- **What needs me**, derived from Bitbucket on every poll, nothing stored by hand:
  - review requests: I'm a reviewer and haven't approved, requested changes or commented since the latest
    push (`↻` when it's a re-review);
  - mentions: a comment `@`-mentions me and I haven't commented after it;
  - my PRs: someone commented or requested changes after my last comment or push.
- **Notifications.** In the herdr TUI, new items raise one notification per poll. Nothing depends on it: new
  items are always at the top of their section.
- **Feedback.** A PR with a review shows its status at the right of its first line (`queued 40s`,
  `running 2min`, `ready 5min ago`), under it what the review says (`3 findings, nothing posted`) and the
  report's address as a link you can ctrl+click. Running rows have a spinner as marker; the header's third
  line counts what the sessions are doing. Cyan runs, yellow waits, green is done, red failed.
- **Layout.** From 30 rows up there is a thin divider between PRs; each section title runs into a rule. From
  120 columns a PR is laid out in columns: name, title and status on the first line; who, the review's outcome
  and the report's address on the second; the PR's Bitbucket address on the third. Narrower panes stack these.
  Both addresses are links (ctrl+click).
- **Enter.** Always goes to the PR's review session, or starts one if there is none. The report and the PR are
  links in the row; `a` and `o` open them too. If a finished review's session was closed, Enter says so
  instead of starting over, which would drop the report; `s` reviews again.
- **Sessions.** `s` queues a review; the poller starts at most `max_parallel_reviews` at once: clone into
  `<clone_root>/<repo>` if missing, `git fetch`, a detached worktree in `<worktree_root>/<repo>-pr-<id>` (no
  local branch is created in the clone), then a session on the host (see the table above), started in
  `<clone_root>` (the skill cds into the worktree), running
  `claude --model opus --effort medium` with `/beta:bkt-pr-review <ws>/<repo>#<id>` as its first prompt (my
  own PRs: `feedback` mode). The session reports back through `cli.ts`, so the row shows queued, running,
  ready, waiting or failed. Nothing is posted until I tell the session what to post.
- **Cleanup.** When a PR with a session is merged or declined, its worktree is removed and its session closed,
  only if the worktree is clean. Clones are never removed. `x` does the same by hand.

## Config

Optional, `config.toml` in the plugin's config dir (`herdr plugin config-dir bkt-pr-reviews` prints it;
outside herdr the same path is used, `~/.config/herdr/plugins/config/bkt-pr-reviews/`):

```toml
workspace = "acme"                  # Bitbucket Cloud workspace
clone_root = "~/IdeaProjects/acme"  # clones live in <clone_root>/<repo>
worktree_root = "~/IdeaProjects/acme/.pr-reviews"   # default: <clone_root>/.pr-reviews
poll_minutes = 10
sweep_minutes = 60
sweep_days = 30
stale_days = 14                     # older review requests fold under "older than 14d"
max_parallel_reviews = 2             # 1 to 16
call_budget = 400                   # Bitbucket calls per hour for the poller, at most 500
reviews_workspace = "reviews"
model = "opus"
effort = "medium"
icons = "unicode"                   # or "nerd", or "ascii" for fonts that draw Unicode badly
idle_minutes = 60                   # poller exits after this long with no view and no live session
width = 42                          # panel width, 34 to 60 columns, or a share of the tab: "33%"
```

## Keys

| Key | Does |
|---|---|
| `Enter`, `e` | focus the PR's session; start one if there is none (doesn't wait for a free slot) |
| `s`, `S` | queue a review for this PR, for every PR in the section |
| `a` | open the review report (claude.ai artifact) |
| `o` | open the PR in Bitbucket |
| `x` | remove the PR's worktree and close its session; press `x` again to confirm |
| `r` | poll now (starts the poller if it isn't running) |
| `Space` | fold the section |
| `Tab`, `shift+Tab` | next, previous section |
| `j` `k`, arrows, `g` `G`, `PgUp` `PgDn` | move, first, last, scroll |
| `Esc` | back to the pane you came from (herdr panel only) |
| `q`, `ctrl+c` | close the panel |
| `?` | all keys |

Opening a URL: the host may have no display, so `a` and `o` always print the URL as plain text in the footer.
On top of that it is an OSC 8 link, it is copied with OSC 52 (herdr forwards the clipboard to the attached
client), and in the herdr TUI the panel asks herdr to activate the link, which is what a click on it does.
Terminals that ignore OSC 8 or 52 still show the text. On wide terminals the content uses the full width.

## What you see

```
 PR reviews · acme
 7 need you · polled 2min ago · 37 calls/h
──────────────────────────────────────────
 ▾ ⚑ Review requests  4 · 1 stale
▌☐ billing-api#412  3h
▌  ABC-3227 Build the reference data for
▌  the invoice templates
▌  review requested · Ann Author
▌  feature/ABC-412 → main
 ✓ billing-api#405  21h
   ABC-3190 Retry failed exports
   new commits · Ann Author
 ◦ portal#88  2d
 ✗ portal#90  3d
 ▸ 1 older than 14d

 ▾ @ Mentions  1
 @ portal#91  2h

 ▾ ⑂ My PRs  1
 ☐ specs#186  17h
 enter start  s queue  S all  o open  ? keys
```

Row markers: `☐` new, `@` mention, `↻` re-review (or a report older than the new commits), `◦` queued,
`⟳` running, `✓` report ready, `◆` the session asks you something, `✗` failed (reason on the selected
row), `☑` posted. Stale rows are dim. Line 2 of the header ends with the poller state: `polled 2min ago`,
the last error in red, or `poller not running, r starts it`.

## Command line

```sh
node cli.ts status                 # poller, last poll, call count, what needs me
node cli.ts poll                   # poll now
node cli.ts show acme/billing#369  # a PR's review record
node poller.ts --once [--sweep]    # one poll in the foreground (development)
```

For other programs there's a versioned JSON interface; the terminal view goes
through the same functions:

```sh
node cli.ts state --json                     # { v: 1, poller, sections[{ id, items[{ id, status, actions }] }] }
node cli.ts queue acme/api#12 --json         # s; also queue-section review|mention|mine (S)
node cli.ts enter acme/api#12 --json         # Enter: focus or start; may return attach or command
node cli.ts open|artifact acme/api#12 --json # o, a: returns url
node cli.ts cleanup acme/api#12 --json       # x (no confirmation here)
node cli.ts refresh --json                   # r
```

Each action returns `{ v: 1, ok, message, ..., state }` and exits 1 when not ok. `--host herdr|hc|none`
picks where sessions start. The header of `cli.ts` has the details.

Data (cache, review records, poller lock and log) is in `~/.local/state/bkt-pr-reviews/`, because the review
sessions write to it and don't get herdr's plugin variables. Panel folds and the panel registry are in the
plugin's herdr state dir.

## Development

```sh
node --test 'herdr-plugins/bkt-pr-reviews/test/*.test.ts'
node herdr-plugins/bkt-pr-reviews/test/sample.ts /tmp/sample      # synthetic data, no real PRs
echo 'workspace = "acme"' > /tmp/sample/config.toml
BKT_PR_REVIEWS_STATE=/tmp/sample HERDR_PLUGIN_CONFIG_DIR=/tmp/sample BKT_PR_REVIEWS_NOW=2026-12-20T12:00:00Z \
  node herdr-plugins/bkt-pr-reviews/panel.ts --snapshot --width 42 --height 40 [--select N] [--help]
```

Overrides: `BKT_PR_REVIEWS_STATE` (data dir), `BKT_PR_REVIEWS_NOW` (ISO time), `BKT_PR_REVIEWS_BKT` (the
`bkt` binary), `BKT_PR_REVIEWS_CONFIG_DIR` (config dir, wins over herdr's), `BKT_PR_REVIEWS_DEMO=1` (demo
mode: no poller, sessions, git or Bitbucket). Run the tests with `HERDR_SOCKET_PATH` unset when inside
herdr.

Files: `bin/bkt-pr-reviews` (launcher per host), `panel.ts` (the view: entry, terminal I/O, toggle), `view.ts` (state, rows, render, keys; pure), `poller.ts`
(daemon, lock, notifications), `poll.ts` (one poll, cache), `derive.ts` (needs-input rules; pure),
`bitbucket.ts` (read-only `bkt api` client), `reviews.ts` (records, status, queue, worktrees, cleanup),
`sessions.ts` (start, prompt, status, focus and close an agent session on herdr, hc or nothing; self-contained,
for other plugins to copy),
`demo.sh` (synthetic-data demo), `model.ts` (sections, item status, actions, JSON snapshot; pure), `backend.ts` (the actions, shared by the
view and the CLI), `cli.ts`, `config.ts`, `text.ts` (width, wrap, icons), `herdr.ts` (socket client, shared panel column; copied
from `herdr-plugins/journal`, keep in sync).
