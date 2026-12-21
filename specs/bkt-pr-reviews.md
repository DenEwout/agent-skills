# bkt-pr-reviews: spec

Status: design agreed in a sparring session on 2026-12-20. Nothing built yet. Branch `bkt-pr-reviews`,
worktree `agent-skills-bkt-pr-reviews`.

## Goal

One herdr shortcut shows every Bitbucket pull request where the ball is in my court. From that list I queue
reviews, which run as real Claude sessions in their own worktree and produce a review page I can open in my
browser. After reading it I tell the session what to post. A PR drops off the list once I've acted and comes
back by itself when the author pushes again.

It replaces the nightly `/pr-review` cron (removed). The reviews were valuable; the cron failed silently
(expired OAuth for two nights, a Codex gate that dropped findings, about half the ticks empty). So: nothing
runs that I didn't queue, every run is a visible pane, and every status is shown in the panel.

Scope is Bitbucket Cloud through `bkt`, and the name says so. No provider abstraction.

## Decisions

| # | Decision | Choice |
|---|---|---|
| 1 | bkt skill | Stays a third-party plugin (`bkt@avivsinai-marketplace`). README lists it and the `bkt` binary as prerequisites. Not vendored. |
| 2 | Finding PRs | Raw Bitbucket Cloud REST API through `bkt api`. Per-repo reviewer query, since Cloud has no workspace-wide one. |
| 3 | Poll scope | Repos of the workspace sorted by `updated_on`; only repos changed since the last poll are re-queried. Results in a JSON cache. |
| 4 | Backstop | Full sweep of repos active in the last 30 days once an hour, because a repo's `updated_on` doesn't move on comments or reviewer changes. |
| 5 | What needs my input | (a) I'm a reviewer with no action since the latest commit, (b) an unanswered @mention in an open PR, (c) feedback on my own PRs since my last action. |
| 6 | Sections | Own PRs are a separate section from review requests and mentions. |
| 7 | State | Derived from Bitbucket on every poll. No local "handled" state. |
| 8 | Poller runtime | Detached process, started lazily by the view or the launcher when none holds the lock; the herdr startup hook is only an extra trigger. Nothing installed outside the plugin (no systemd, no cron). |
| 9 | Surface | Right side panel per `herdr-plugins/UI.md` (42 columns, one `bkt-pr-reviews.toggle` action), plus herdr notifications for new items. Changed from "popup" on 2026-12-20 to share one UI with the journal plugin. |
| 10 | When reviews run | I queue PRs in the panel; queued reviews run in the background. Nothing runs unqueued. |
| 11 | Run shape | An interactive Claude session in a herdr tab in a `reviews` workspace. In a plain terminal nothing is started; the view gives the command to run. Not `claude -p`. |
| 12 | Checkout | Clone to the clone root if missing, then a git worktree per PR. My working copies are never touched. |
| 13 | Review engine | Built-in `/code-review`, wrapped by a thin skill that owns context, report and posting but no review logic. |
| 14 | Context | PR description, existing comments, and the Jira issue whose key appears in the PR title or branch. |
| 15 | Report | Private claude.ai artifact per PR, always the same skeleton. Opened in the browser from the panel. |
| 16 | Posting | Claude drafts, I post. Nothing goes to Bitbucket until I tell the session what to post and which verdict. |
| 17 | Own PRs | Enter starts an address-feedback session, the skill's second mode. |
| 18 | Cleanup | Worktree and session stay while the PR is open. Removed when it's merged or declined, only if clean. |
| 19 | Build | Everything in one go, in this repo. |
| 20 | Layers | Backend with a JSON CLI, a terminal view on the same functions, and a thin herdr layer, per "Layers" in `herdr-plugins/UI.md`. Runs in the herdr TUI and in any terminal. The Herdr desktop app is not a target (dropped 2026-12-20). |

## Architecture

```
 herdr server start
   └─ [[startup]] hook (one-shot) ─► spawns detached poller, lock file
                                        │  every 10 min: incremental
                                        │  every 60 min: full sweep (30 days)
                                        │  bkt api ... (read-only)
                                        ▼
                                  cache.json ◄──────────────┐
                                        │                    │ status + artifact URL
 prefix+key ─► side panel (TUI) ────────┤                    │
   s  queue review ─► reviews workspace ─► tab per PR ─► claude in worktree
   Enter  focus the session                          └─ /beta:bkt-pr-review <ws>/<repo>#<id>
   a  open artifact URL                                    ├─ bkt: PR, comments, diff base
   o  open PR in Bitbucket                                 ├─ Jira issue (Atlassian MCP)
                                                           ├─ /code-review against target branch
                                                           ├─ publish artifact (skeleton)
                                                           └─ wait for "post 1 and 3, request changes"
```

Two deliverables:

- `herdr-plugins/bkt-pr-reviews/`: manifest, poller, panel. Node 24 running TypeScript directly, no build
  step, no dependencies. UI rules in `herdr-plugins/UI.md` and reference code in `herdr-plugins/journal/`
  (`text.ts`, `view.ts`, `herdr.ts`), both on branch `auto-journal`. Copy, don't import.
  Manifest commands are `["node", "<file>.ts", ...]`, with Node 23.6 or newer on the system PATH.
- `plugins/beta/skills/bkt-pr-review/`: the skill, modes `review` and `feedback`.

## Where it runs

Per "Layers" in `herdr-plugins/UI.md`. The view is a standalone terminal program (`node panel.ts` works
in any terminal); the herdr plugin is a thin layer around it. `bin/bkt-pr-reviews` opens it.

| Function | herdr TUI (`HERDR_ENV=1`) | Any other terminal |
|---|---|---|
| Open the view | `bkt-pr-reviews.toggle`, right side panel | runs in place |
| Start the poller | startup hook, and lazily from the view or launcher | lazily from the view or launcher |
| Review session | tab in the `reviews` workspace (`herdr agent start`) | not started; the view prints the command to run |
| Focus a session (`Enter`) | `herdr agent focus` | shows the command |
| Session status for the row | herdr agent status | the session's own reports |
| New item signal | herdr notification, plus pending rows first | pending rows first |
| Worktree | plain `git worktree` | plain `git worktree` |

Rules:

- Session calls (start, focus, status, close, notify) sit behind one interface in `sessions.ts`, with a herdr
  and a null implementation. Poller, cache, derivation and the view never call herdr directly.
- The poller's lifetime isn't tied to the herdr server. It exits after a period with no view and no live
  review session, and is restarted lazily. It works from a bare environment (see Implementation notes,
  bkt credentials).
- Nothing depends on a notification being seen.
- Three icon sets: `unicode`, `nerd`, `ascii`. URLs are always also printed as text.
- The code still has an `hc` (desktop app) implementation in `sessions.ts` and an hc branch in the launcher,
  from before the desktop app was dropped. Removing them waits for Ewout's confirmation.

## Poller

Verified against the live API on 2026-12-20:

- `GET /user` gives my `uuid`, used in all filters.
- `GET /workspaces/{ws}/pullrequests/{uuid}?state=OPEN` returns PRs I authored (48 at the time). It does not
  return PRs where I'm a reviewer, and adding a reviewer filter yields nothing.
- `GET /repositories/{ws}/{repo}/pullrequests?q=state="OPEN" AND reviewers.uuid="{uuid}"` works.
- `GET /repositories/{ws}?sort=-updated_on` works. The workspace has 646 repos, more than 100 updated in
  December.
- A repo's `updated_on` follows pushes. A new PR is caught because its branch was pushed. A comment or a
  reviewer added without a push is not, hence the hourly sweep.

Budget: Bitbucket allows roughly 1000 calls per hour. A full sweep is about 150 repo calls plus comment
scans; incremental runs are a handful. The poller counts its calls per hour, logs them, and backs off on
429. It must stay under half the limit so `bkt` remains usable for me and for sessions.

Per poll:

1. List repos sorted by `updated_on`, stop at the last-seen timestamp (or 30 days for a sweep).
2. Per repo: open PRs where I'm a reviewer.
3. Own PRs: the workspace endpoint, one call (paged).
4. Mentions: for open PRs in polled repos updated since the last poll, fetch comments and look for my
   account id in mention markup. This is the expensive part; cache per PR by `updated_on`.
5. Derive status per PR (next section), write `cache.json` atomically, raise a herdr notification for PRs
   that newly need input.
6. For PRs that turned merged or declined: prune (see Cleanup).

Process rules:

- Single instance by lock file. Every start trigger is a no-op when a live poller holds the lock.
- See "Hosts" for when it starts and exits.
- Logs to the plugin's state dir. The panel shows "last polled", call count and the last error, so a dead
  or failing poller is visible. A manual refresh key triggers a poll.
- This VPS drops connections often: every call retries with backoff, and a failed poll keeps the previous
  cache instead of emptying the list.

Config (plugin config dir): `workspace` (default `acme`), `cloneRoot` (default `~/IdeaProjects/acme`),
intervals, sweep window, stale threshold, `maxParallelReviews`.

## Needs-input rules

All derived from Bitbucket; "my last action" is the latest of my approval, change request or comment.

| Section | Listed when |
|---|---|
| Review requests | I'm a reviewer and my last action is older than the latest commit, or I never acted. |
| Mentions | A comment mentions me and I haven't commented after it. |
| My PRs | A reviewer commented or requested changes after my last comment or push. |

Consequences:

- After I approve, request changes or comment, the PR leaves the list at the next poll. The session that
  posted triggers a poll right away so it doesn't linger.
- New commits put it back, marked "re-review", and the existing worktree and session are reused.
- Requests untouched for longer than the stale threshold are folded under a toggle, not dropped.

## Panel

Follows `herdr-plugins/UI.md`: a right side panel, 42 columns, opened, focused and closed by the single
action `bkt-pr-reviews.toggle`. It reads the cache and never calls the API itself. If another plugin's panel
is open in the tab, it stacks below it in the same right column.

Header: line 1 what this is and the number of PRs that need me; line 2 ends with the poller state
(`polled 2min ago`, last error in red).

Sections, in this order: review requests, mentions, my PRs. Rows that newly need me come first and get the
selection when the panel opens.

Per row: repo, PR id, title, author, age, and a status icon from the guide's table:

| Status | Icon |
|---|---|
| new, needs me | `☐` (mention: `@`) |
| queued | `◦` |
| running | `⟳` |
| ready, artifact available | `✓` |
| session waits for me | `◆` |
| failed, reason on the selected row | `✗` |
| re-review after new commits | `↻` |
| stale | dim, no icon |

Keys beyond the guide's standard set (`Esc`, `q` close, `j` `k`, `Space` fold, `r` refresh, `?`):

| Key | Does |
|---|---|
| `Enter` | focus the PR's session, start it if there is none |
| `s` / `S` | queue a review for this PR / for all in the section |
| `a` | open the review artifact outside herdr |
| `o` | open the PR in Bitbucket |
| `x` | clean up the PR's worktree, asks once |

Opening a URL: the VPS is headless, so per the guide the panel emits an OSC 8 link and copies the URL with
OSC 52. To verify during the build on herdr 0.9.1.

`node panel.ts --snapshot --width 42 --height 40` prints one plain-text frame for review and tests.

## Starting a session

1. Repo at `<cloneRoot>/<repo>`? If not, `bkt repo clone` it there.
2. `git fetch`, then a worktree for the PR's source branch (`herdr worktree`), named after the PR id.
3. A tab in the `reviews` workspace, cwd in the clone root (the group folder I start my own sessions in, so
   claude already trusts it; a fresh worktree folder can stop at a prompt nobody sees), running `claude` with
   `/beta:bkt-pr-review <ws>/<repo>#<id>` as its first prompt. The skill reads the worktree from the review
   record and cds into it. A worktree outside the clone root is the cwd itself. Own PRs get mode `feedback`.
4. The tab is recorded in the cache so Enter can focus it and herdr's agent status feeds the row status.

At most `maxParallelReviews` run at once (default 2); the rest stay `queued`. A session that stops on an
auth error or a permission prompt shows as `waiting` or `failed`, never as silently done.

Model: Opus at medium effort, per my defaults.

## Skill `bkt-pr-review`

Thin by design: it owns context, the report and posting. Finding bugs is `/code-review`'s job.

Mode `review`:

1. `bkt` for PR metadata, description, existing comments, source and target branch.
2. Jira key from the title or branch name (for example `BILLING-3227`); fetch the issue through the
   Atlassian MCP. No key or no access: note it in the report and continue.
3. Run `/code-review` on the diff against the PR's target branch (not the repo default).
4. Fill the report skeleton, publish it as a private artifact, write URL and status back for the panel.
   A re-review republishes the same artifact with the delta on top.
5. Stop and wait. Summarise in the terminal which findings exist and that nothing has been posted.
6. On my instruction ("post 1 and 3, request changes"): inline comments and verdict through `bkt`, under my
   account, in the language of the PR. Then trigger a poll.

Mode `feedback` (my own PRs): load the open reviewer comments, propose per comment a fix or a reply, apply
fixes only when I say so, never push or reply on its own.

Report, fixed order. The page is a fixed template (`plugins/beta/skills/bkt-pr-review/report/template.html`)
that `report/build.mjs` fills from the session's `review.json`, so every report looks and works the same and
the session never writes HTML:

1. Header: repo, PR, author, branches, Jira key and summary, links.
2. Verdict proposal: approve, request changes or comment, in one line with the reason.
3. Three questions, answered for every PR: what is the blast radius, is it proven that it works, can it be
   done simpler (less code at the same quality, no non-functional requirements nobody asked for, no scope
   creep). Each has a rating and names its evidence.
4. Does it do what the ticket asks: ticket intent against the change.
5. Findings: numbered, severity, file and line, the code at that place (read from the worktree by the
   builder, added lines marked), explanation, a suggested change as a diff where the fix is concrete, and
   the proposed comment text as it would be posted.
6. Existing discussion: what others already raised, so I don't repeat it.
7. Not reviewed: what was skipped and why (generated code, too large, no access).

The page is interactive but posts nothing: I tick findings, edit comment texts, pick a verdict, and copy
an instruction (`post 1, 3; request changes`, plus `N: text` for an edited comment) to paste in the session.

The findings' numbers are what I refer to when telling the session what to post.

Note: the report contains ACME code snippets and leaves the VPS for claude.ai as a private artifact. That
was accepted in the sparring session.

## Cleanup

When a PR is merged or declined the poller removes its worktree and closes its tab, but only if the
worktree is clean. A dirty worktree is flagged in the panel and left alone. Clones are never removed.

## Open points to verify during the build

- `[[startup]]` in the plugin manifest: installed herdr is 0.9.1, and the only manifest I've seen using it
  (`herdr-software-factory`) declares `min_herdr_version = "0.9.5"`. Check the 0.9.1 parser; a herdr update
  may be needed.
- The exact markup of mentions in Cloud comment bodies (`@{account_id}` in `content.raw`).
- Whether approvals and change requests carry a timestamp in the PR's `participants` (`participated_on`),
  or need the activity endpoint.
- How a session reports the artifact URL back: a small file in the plugin state dir keyed by PR is the
  simplest.
- Passing `/code-review` an explicit base branch from inside a skill.
- Handing a URL from a panel on a headless host to the laptop's browser.

## Prerequisites

- `bkt` binary, authenticated against Bitbucket Cloud (`bkt auth status`), token in `BKT_TOKEN`.
- Claude Code plugin `bkt@avivsinai-marketplace` (`/plugin marketplace add avivsinai/skills-marketplace`).
- herdr with plugin panes and startup hooks, Node 24.
- Atlassian and claude-artifacts connectors available in Claude sessions.

## Implementation notes

Built on 2026-12-20 against herdr 0.9.1, bkt 0.31.1 and Node 24.20. Where the build deviates from the text
above, this section wins.

### Open points, resolved

- **`[[startup]]` on 0.9.1: supported.** It is in 0.9.1's manifest schema (`herdr api schema`,
  `PluginManifestStartup { command, platforms }`), `herdr plugin link` parses it, and the binary has
  `App::run_plugin_startup_hooks` with a `plugin.startup` invocation source. It does not run on `link` or
  `enable`, only at server start, which I did not trigger (no restart of the live server). As agreed, the panel
  also starts the poller when it opens and no live poller holds the lock, and `r` / `cli.ts poll` do too.
- **Mentions:** `@{<account_id>}` in `content.raw` (the html has `<span class="ap-mention" data-atlassian-id=…>`).
  Verified on live comments.
- **Timestamps of my actions:** `participants[].participated_on` exists, but list endpoints don't return
  participants and it gives only the latest action. The poller uses the activity endpoint instead
  (`/pullrequests/{id}/activity`, newest first): `update` entries carry the source commit hash and date (so the
  time the current head first appeared, i.e. the push), plus `comment` (with `content.raw`, so mentions come
  from the same call), `approval` and `changes_requested`. One call per PR whose `updated_on` moved; comments do
  move a PR's `updated_on` (checked live), so caching activity per PR by `updated_on` is sound.
- **Reporting back:** `cli.ts report <ref> --status … --artifact <url>` writes the PR's review record. The tab's
  env carries `BKT_PR_REVIEWS_CLI` so the skill can find it (`node "$BKT_PR_REVIEWS_CLI" report …`).
- **`/code-review` with a base branch:** the built-in takes a base branch as its target (`/code-review medium
  origin/<target>` reviews the checked-out commit against it). The skill invokes it that way after fetching the
  target branch.
- **URL from a headless host:** the attach is `herdr --remote` (the VPS runs `remote-client-bridge`), so the herdr
  client runs on the laptop. `a` and `o` follow UI.md: the URL as an OSC 8 link in the footer plus an OSC 52 copy
  (herdr has client clipboard forwarding). In addition the panel calls `pane.link.activate` on that link cell,
  which is what a click does and should hand the URL to the laptop's client. Not verified end to end:
  `pane.link.resolve` refuses panes that aren't on screen, and I did not open URLs on the user's screen.
  Per Hosts, none of this is relied on: the footer always keeps `<what>: <url>` as plain text, and
  `pane.link.activate` is only called from a herdr TUI panel.

### Deviations and choices

- **Data location.** Cache, review records, poller lock and log live in `~/.local/state/bkt-pr-reviews/`, not in
  the plugin's herdr state dir, because sessions write there and don't get herdr's plugin variables (UI.md,
  Behaviour). Panel folds and the panel registry stay in `HERDR_PLUGIN_STATE_DIR`.
- **Worktrees** are plain `git worktree add --detach <clone_root>/.pr-reviews/<repo>-pr-<id> origin/<source>`,
  not `herdr worktree`: herdr's worktree helper creates a workspace per worktree, which conflicts with one tab per
  PR in a shared `reviews` workspace. Detached, so no local branch is created in my clone; the only writes to
  a clone are `git fetch` and the worktree itself. Feedback mode pushes with `git push origin HEAD:<source>`, and
  only when asked.
- **Sessions** go through `sessions.ts`, one self-contained file (Node built-ins only, usage comment at the top)
  meant to be copied by other plugins. `hostFor("herdr" | "hc" | "none")` gives `start`, `prompt`, `status`,
  `focus`, `close`, `notify`; a session is a plain-JSON `SessionRef` stored in the review record. The host is
  the one of the view that queued the review (`detectHost()`: `HERDR_ENV=1` first, then `HC_TERMINAL_ID`), so
  the poller starts it where the user is.
  - herdr: tab in the `reviews` workspace, `agent.start` (kind `claude`, `--model opus --effort medium`), then
    `agent.prompt`. If claude is blocked at startup or can't take the prompt yet, the row shows `waiting` and
    the poller sends the prompt once the agent is idle. An agent that already runs under the name is reused,
    and a review whose tab is gone before it got its prompt is queued again. Enter: `agent.focus`, falling back to tab and pane focus.
  - hc: `hc run --bg --json --name pr-<repo>-<id> --cwd <clone root> --no-parent --no-notify -- claude --model …
    "/beta:bkt-pr-review …"`. The prompt is claude's own argument, so it doesn't depend on hc's first-message
    delivery. Status from `hc get --json` (`state` live/finished, `status` idle/working/done/blocked/error).
    `--no-parent` because the poller is a detached process, not an hc terminal. Enter runs `hc attach` in the
    view's own terminal and redraws when you detach (ctrl+\): the desktop app can't be told to show a terminal.
  - none (plain terminal): nothing is started; the worktree is prepared, and the row and Enter give the
    `cd … && claude …` command to run by hand. The row then follows the session's own reports.
  - hc terminals get no env from the plugin (wrapping argv in `env` hides the agent from hc), so the skill finds
    the CLI through `~/.local/state/bkt-pr-reviews/cli.json`, which the poller and every view write.
  Re-queuing a PR with a live session re-prompts that session; the skill moves the clean worktree to the new
  head itself.
- **`Enter` on a PR without a session** starts it right away, without waiting for a free slot; `s` respects
  `max_parallel_reviews`. Ready or idle sessions don't hold a slot, only starting and working ones.
- **Mention candidates** are all open PRs in polled repos updated within the sweep window. Their activity is
  fetched after mine and the review requests, and waits for the next hour when the budget runs low (the header
  shows `N waiting`).
- **Activity paging** stops at the first older-hash `update` (the push of the current head is behind us), at most
  3 pages. Edge cases this misses: an unanswered mention older than the last push on a long PR, and "never
  acted" vs "acted before the push" on PRs with more than 150 activity entries (both still land in review
  requests, only the reason differs).
- **Budget.** The first live sweep listed 154 repos active in 30 days and used 240 calls with the test budget
  capped at 250 (40 activity fetches deferred); an incremental poll with nothing changed costs 2 calls. Steady
  state is roughly one sweep (~160 calls) plus six incrementals per hour. Default `call_budget` is 400, capped at
  500 in config so the poller can't take more than half of Bitbucket's ~1000/h.
- **Status per row.** `posted` uses `☑` (UI.md's "done"). A `ready` or `posted` report older than what made the
  PR need me again shows as `↻` with "last report predates the new commits". `failed` covers a start that failed,
  a skill report of `failed`, and a pane that disappeared before reporting.
- **Notifications.** One per poll: a single PR gets its own title, several get a count. Sound `request`. Only
  the herdr TUI shows them; elsewhere the poller logs it, and pending rows first is the signal.
- **Poller lifetime.** It no longer exits when the herdr server is gone. It exits after `idle_minutes` (default
  60) with no open view and no live session; views write a heartbeat to `<data>/views/<pid>` every minute.
  Started lazily by the view, `bin/bkt-pr-reviews`, `cli.ts poll` and the herdr startup hook.
- **Launcher** `bin/bkt-pr-reviews`, reconciled with the journal's `bin/journal` (ecbe9cf): it follows
  symlinks, has `--here` and `--help`, and passes the CLI subcommands (`state`, `queue`, ... `status`) to
  `cli.ts`. herdr TUI: `herdr plugin action invoke toggle --plugin bkt-pr-reviews`. Desktop app: one hc
  terminal `bkt-pr-reviews`, `--outlive-parent --no-notify`. It passes HOME, PATH and the plugin's overrides,
  because hc starts programs with its own environment, and prints the address. Kept from mine: it starts the
  poller, falls back to the view in place when the herdr plugin isn't installed, and rejects an unknown
  command with exit 2 instead of opening the view (found when a test typo started a real poller).
- **View as a standalone program.** `node panel.ts` runs in any terminal. Panel registry, focus back and
  close-through-herdr only happen in a herdr TUI pane (`HERDR_ENV=1` and `HERDR_PANE_ID`); elsewhere `q` exits
  in place and `Esc` does nothing and isn't offered. Content uses the full width on wide terminals.
- **Icons**, reconciled with the journal's `text.ts`: same width code, `ICON_SETS`, `markerWidth`, and the
  journal's glyphs for shared meanings in every set (ascii `[ ]` open/new, `[x]` done/posted, `...` running,
  `ok`, `!` failed, `|` bar, `-` rule and separator, `+` more). ASCII row markers can be three columns, so
  the gutter is `2 + markerWidth`, padded per row as in the journal. Keys are written as text (`enter start`,
  `space fold`) in every set, per UI.md; my earlier `⏎`/`␣` are gone. ASCII forms of this plugin's own
  icons: review request `R` (not `!`, which is now failed), my PR `Y`, mention `@`, queued `o`, waiting `?`,
  re-review `r`, branch arrow `->`.
- **Keys.** `Tab` goes to the next section header and `shift+Tab` to the previous one, wrapping, per UI.md (a
  panel without an input box). An earlier "no Tab" instruction came from the orchestrating session before the
  guide covered it, and is withdrawn. `x` asks once by needing a second `x`.
- **Config outside herdr.** Without `HERDR_PLUGIN_CONFIG_DIR` (any terminal outside herdr, the CLI called by
  another program)
  the config is read from herdr's path for the plugin, `$XDG_CONFIG_HOME/herdr/plugins/config/bkt-pr-reviews`
  (default `~/.config`), so every host uses the same settings. Before, it silently fell back to defaults.
- **hc sessions** resolve `claude` to an absolute path from the poller's PATH before `hc run`, since hc
  starts programs with its login environment. A wrapper like `env` would hide the agent from hc.
- **Backend and JSON CLI.** `model.ts` (pure: sections, item status, available actions, the snapshot) and
  `backend.ts` (the actions) are shared by the terminal view and `cli.ts`, so a later front end only calls
  the CLI. `cli.ts state --json` returns `{ v: 1, workspace, needYou, poller, sections[{ id, title, count,
  stale, items[] }] }`. Item ids are the PR key `<ws>/<repo>#<id>`, and section ids are `review`, `mention`
  and `mine`. Each item carries its status, detail, URLs, session (host, name) and `actions` (`start` or
  `focus`, `queue`, `artifact`, `open`, `cleanup`). One command per panel action: `queue <ref>...`,
  `queue-section <id>`, `enter`, `open`, `artifact`, `cleanup`, `refresh`. With `--json`, each returns
  `{ v: 1, ok, message, [url | attach | command | queued], state }`, with exit code 0 when ok and 1 when not.
  `cleanup` doesn't confirm; the front end asks. `--host herdr|hc|none` picks where sessions start.
  Additive fields keep `v: 1`. The poller block has `running` and `ageSeconds` (cache age, seconds since the
  last successful poll). `state` reads only the cache and review records, never Bitbucket. It asks each
  session's host for its agent status with a limit of 600ms per session (`unknown` after that), so it answers
  within a second. Checked with only HOME and PATH set, cwd `/`, stdin closed: `bin/bkt-pr-reviews state
  --json` printed only JSON on stdout and nothing on stderr, in about 0.2s (0.6s on the first, cold run).
  `--cwd <dir>` is accepted and ignored. `check` does one `GET /user` through the poller's client, to verify
  that bkt's token is reachable from where it runs.
- **bkt credentials.** This host has no keyring. bkt reads `BKT_TOKEN` (plus `BKT_HOST`, `BKT_USERNAME`) from
  its environment; without it, it falls back to an encrypted file store that asks for a passphrase, which
  failed with "inappropriate ioctl for device" in a bare environment. An interactive shell gets them from
  `~/.config/bkt/env` (sourced by `~/.bashrc`); a detached poller, `hc` or `env -i` doesn't. `bitbucket.ts`
  is the one place that decides how bkt runs (the poller's client, `bkt repo clone` and `check` all use it):
  - `BKT_TOKEN` set: bkt runs directly.
  - Otherwise, if the env file exists (`bkt_env_file`, default `~/.config/bkt/env`): bkt runs through
    `sh -c`, which sources the file first. The path and bkt's arguments are positional parameters, not part
    of the script. The file is tried in a subshell first, with output dropped, so a broken file gives
    "bkt env file failed to load" and never shows its contents. The values are never read, logged or printed.
  - Neither: fail at once with "bkt has no token: set BKT_TOKEN or ~/.config/bkt/env", which shows in the
    panel header. Not retried.
  - stdin is always closed, so bkt can't prompt; git runs with `GIT_TERMINAL_PROMPT=0`.
  - The binary is found through `BKT_PR_REVIEWS_BKT`, the `bkt_bin` config key, PATH, then `~/go/bin`,
    `~/.local/bin`, `/usr/local/bin` and `/opt/homebrew/bin`, because a bare PATH (`/usr/bin:/bin`) doesn't
    have `~/go/bin`, where bkt is here.
  Verified once for real: `env -i HOME=$HOME PATH=/usr/bin:/bin bin/bkt-pr-reviews check --json`, one
  `GET /user`, ok, nothing on stderr. So the poller works from a bare environment too.
- **Section icons** `⚑` (review requests), `@` (mentions) and `⑂` (my PRs), now in UI.md's icon table.
- **Files.** `model.ts` and `backend.ts` hold the shared logic (see Backend and JSON CLI). Entry points:
  `bin/bkt-pr-reviews`, `panel.ts` (view, `--toggle`, `--snapshot`), `poller.ts`
  (`--start`, `--run`, `--once`), `cli.ts` (`report`, `show`, `poll`, `status`). `sessions.ts` is the host
  interface (see Sessions). `herdr.ts` is a copy from the journal
  plugin (stacking version, 30bb68b) with only the plugin's own env names changed.
- **Node.** Node 26 is on the system PATH (`/usr/local/bin/node`, ahead of Ubuntu's Node 22 on the herdr
  server's PATH), so per UI.md (Code, 85802df) the copied `run.sh` is gone. Manifest commands are
  `["node", "<file>.ts", ...]`, the launcher calls `node`, the poller re-spawns itself with
  `process.execPath`, and the skill runs `node <cli>`. `cli.json` is now `{ "cli": ".../cli.ts" }`, and
  sessions no longer get `BKT_PR_REVIEWS_RUN`. Tests pass on `/usr/local/bin/node` v26.15.1. A caller's PATH
  must have `/usr/local/bin` before `/usr/bin`. With only `/usr/bin:/bin`, `node` is Node 22 and fails on
  `.ts` (`ERR_UNKNOWN_FILE_EXTENSION`); run.sh used to cover that. The bare-environment checks in the JSON CLI
  and bkt credentials notes ran under run.sh. Rerun without it, with `PATH=/usr/local/bin:/usr/bin:/bin`:
  `state --json` gives JSON only, nothing on stderr, in 0.23s.
- **Sizes** (UI.md, Sizes; a7bbd80). The view draws for its own terminal on every resize; a resize clears
  the screen and keeps the selection in view. Up to 12 rows: one header line (title, the count, then as much
  poller state as fits) and no rule. Up to 6 rows: no footer, but a message (a URL) still shows, wrapped and
  whole. Under 34 columns: shorter section summary (`4` instead of `4 · 1 stale`) and stale row (`1 older`).
  Under 40 columns the help puts the key above its text, as in the journal. Header lines and hints never
  wrap; each has wordings from long to short. Poller state outranks the longer count wording (`7 · ✗ poller
  off` over `7 need you`). A poll error no longer sits in the header in full: the header says `✗ poll failed`
  and the message is the first body line, red and wrapped. Help scrolls with j k, the arrows and the page
  keys; any other key closes it. Tested over a grid of 16 to 120 columns by 4 to 40 rows: every line fits,
  the title is on line 1. The trailing erase-below after the last line is gone, as in the journal.
- **Zoom on narrow tabs.** `herdr.ts` is the journal's copy again (a7bbd80: `fitsBeside`, `tabWidth`,
  `place`, unzoom in `focusBack`), with only the call id and env names changed. Its test is copied as
  `test/herdr.test.ts`. Checked on herdr 0.9.1 in a throwaway instance (tmux on its own socket, temp HOME,
  session `bkttest`, demo data, never the live server):
  - At 60 columns the toggle opened the panel zoomed.
  - Esc unzoomed and focused the first pane.
  - A toggle from there focused the panel and zoomed it again; a toggle on the focused panel closed it and
    emptied the panel registry.
  - At 140 columns (tab area 114) it split right at exactly 42 columns, not zoomed.
  - Shrinking to 60 with the panel open, then toggling, zoomed it.
  - At 30x10 the zoomed panel redrew with a one-line header and no footer.
- **Demo.** `demo.sh` (journal style): the panel on `test/sample.ts` data in its own dir, also `sizes`
  and `clean`. `BKT_PR_REVIEWS_DEMO=1` turns off the poller (neither the view nor `s`, `S`, `enter` or `r`
  start or poke it), sessions, git and polling; `x` only drops the demo record. The view shows a "synthetic
  data" note. `BKT_PR_REVIEWS_CONFIG_DIR` overrides herdr's config dir, so the demo has its own config
  inside herdr. Inside herdr it uses `HERDR_BIN_PATH` to find herdr. No live mode.
- **Request changes** has no `bkt pr` subcommand; the skill uses `bkt api …/request-changes -X POST`, only on
  the user's instruction.
- The skill has `disable-model-invocation: true`: it posts to Bitbucket on instruction, so it only runs when
  started explicitly.
