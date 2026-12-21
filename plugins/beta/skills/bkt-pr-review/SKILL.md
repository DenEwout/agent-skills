---
name: bkt-pr-review
description: Review a Bitbucket Cloud pull request, or work through the feedback on one of my own, in the PR's worktree. Gathers the PR, its discussion and its Jira issue, runs the built-in /code-review against the PR's target branch, publishes a fixed-shape report as a private artifact, then waits; nothing is posted to Bitbucket until the user says what to post. Started by the bkt-pr-reviews herdr panel, or by hand with a PR reference.
argument-hint: "[feedback] <workspace>/<repo>#<id>"
disable-model-invocation: true
---

Thin wrapper around `/code-review` for Bitbucket Cloud PRs. This skill owns the context, the report, the
posting and three questions about the change as a whole (below). Finding bugs is `/code-review`'s job: don't
hunt for bugs yourself.

Spec: `specs/bkt-pr-reviews.md` in the agent-skills repo. Needs the `bkt` CLI (authenticated) and the
`bkt@avivsinai-marketplace` plugin for `bkt` usage details, the Atlassian connector for Jira and the
claude-artifacts connector for the report.

## Arguments

`$ARGUMENTS` is `<workspace>/<repo>#<id>` (mode `review`) or `feedback <workspace>/<repo>#<id>` (mode
`feedback`, for my own PRs). Example: `acme/billing#369`. Without a valid reference, ask for one and stop.

## Hard rules

- **Nothing goes to Bitbucket until the user says so.** No comment, approval, change request, decline or
  merge, also not "just a draft" or a pending comment. Reading through `bkt` is always fine.
- **Never push, never commit**, in either mode, unless the user explicitly asks in this session.
- Work only in this PR's worktree (see Setup). Never switch branches or check out commits in any other
  working copy, and change nothing in the folder the session started in.
- Post under the user's account, in the language of the PR (title, description, existing discussion).

## Reporting back to the panel

The panel shows what this session reports. Find the plugin's CLI, the same way in the herdr TUI
(`HERDR_ENV=1`), the Herdr desktop app (`HC_TERMINAL_ID`) and a plain terminal:

- `BKT_PR_REVIEWS_CLI` when set (herdr tabs get it);
- otherwise `cli` from `~/.local/state/bkt-pr-reviews/cli.json` (the plugin writes it; hc terminals
  get no env from the plugin).

Then report with:

```sh
node <cli> report <ref> --status <status> [--artifact <url>] [--message "<short text>"]
```

Statuses: `running` (at the start), `ready` (report published, waiting for instructions), `waiting` (you ask the
user something before you can continue), `failed` (with the reason as message), `posted` (after posting; this
also makes the poller poll right away, so the PR leaves the list). Messages are short and lowercase, e.g.
`3 findings, nothing posted`. If neither source exists (plugin not installed), skip reporting and say once that
the panel won't show this session's status.

`node <cli> show <ref>` prints the record: the previous artifact URL (`review.report.artifact`) and why the
PR needs the user (`need`).

Always print artifact and PR URLs as plain text too; terminals may not make them clickable.

## Setup (both modes)

1. Report `running`.
2. PR metadata, read-only: `bkt pr view <id> --repo <repo> --workspace <ws> --json` for title, description,
   author, source and target branch, reviewers, state. If it is not open, report `failed` ("pr is <state>")
   and stop.
3. Worktree: the panel prepares a dedicated, detached worktree under `<clone root>/.pr-reviews/` and starts
   you in the clone root (the folder that holds all clones), not in the worktree. Go there first:
   - `node <cli> show <ref>` gives the path as `review.worktree`. `cd` into it, on its own, as the first
     command, and check with `pwd` in a next command that it stuck. Everything after this (git, the code
     review, edits in feedback mode) happens in that folder.
   - No record or no `review.worktree` (started by hand, plugin not installed): the cwd itself has to be the
     worktree.
   - If the `cd` doesn't stick, report `waiting` ("can't enter the worktree"), tell the user to start the
     session in the worktree, and stop.

   Then check with `git rev-parse --git-common-dir` vs `--git-dir` that the cwd is a linked worktree, and
   `git fetch origin <source> <target>`. If `git status --porcelain` is empty and HEAD is not
   `origin/<source>`, run `git checkout --detach origin/<source>` (a re-review after new commits). If it is
   dirty, or the cwd is not a linked worktree, don't touch it: report `waiting`, tell the user and stop.
4. Discussion: `bkt pr comments <id> --repo <repo> --workspace <ws> --details --json` (inline and general,
   with authors, file and line, resolved or not).
5. Jira: the first key matching `[A-Z][A-Z0-9]+-[0-9]+` in the title, else in the source branch (e.g.
   `BILLING-3227`). Fetch it with the Atlassian connector (`getJiraIssue`): summary, description, acceptance
   criteria. No key or no access: note it for the report and continue.

## Mode `review`

1. Run the built-in code review on the PR's change, against the PR's target branch, not the repo default:
   invoke the `code-review` skill with args `medium origin/<target>`, with the worktree as cwd. It reviews
   the checked-out commit against that base. The review can run as a background agent that doesn't inherit
   your `cd`: when it comes back, check that it looked at this PR's change (the files of
   `git diff --stat origin/<target>...HEAD` in the worktree). If it reviewed nothing or another range, run it
   again and name the worktree path and the range `origin/<target>...<PR head commit>` in the args. Don't pass `--comment`, `--fix` or any flag that writes somewhere.
2. Collect its findings. Drop nothing silently: if you judge a finding wrong, keep it and say why.
3. Answer the three questions (next section). A concrete simplification you'd ask the author for becomes a
   finding of its own, numbered after the code review's, so it can be posted like the others.
4. Build the report page and create it as a **private** claude.ai artifact (claude-artifacts connector;
   read its `guide` pages topic first). The page is a fixed template that you fill with data, so every
   report looks and works the same. Don't write the HTML yourself.
   - Work in `<git dir>/pr-review/`, where `<git dir>` is `git rev-parse --absolute-git-dir` in the worktree.
     Files there never make the worktree dirty and go away with it.
   - Write `review.json` there (fields below).
   - Run `node <this skill's folder>/report/build.mjs review.json --worktree <worktree> --base origin/<target>
     --out report.html`. It looks up the code of every finding in the worktree and turns suggestions into
     diffs. It prints how many findings got code; a finding it couldn't read is named with the reason: fix
     its `file` or `line` and build again.
   - Create the artifact from `report.html` (as `index.html`), titled `PR review: <repo> #<id>`. A re-review
     republishes the same artifact (slug from the previous URL in `show`) with `since` filled in: what
     changed, which earlier findings are fixed or still open (`status` per finding).
5. Report `ready` with `--artifact <url>` and a message like `3 findings, nothing posted`.
6. In the terminal: the artifact link, the three answers in one line each, the findings as a numbered list
   (number, severity, file:line, one line), the verdict proposal, and the sentence "Nothing has been posted." Then stop and wait.

### The three questions

Every review answers these, in the report's `assessment`. Answer from what you looked up in the worktree, the
PR and the ticket, and name the evidence (class, test, file, count). "I couldn't tell" with the reason is a
valid answer; a guess is not.

1. **What is the blast radius?** What else breaks if this change is wrong, and for whom.
   - Look up who uses what changed: callers of changed methods and classes (search the clone, and the other
     clones in the clone root when the artifact is a shared library or API), changed public contracts (REST
     paths, messages, schemas), database migrations, configuration that has to exist at startup, shared
     modules.
   - Say whether it can be rolled back by a redeploy, or leaves something behind (data, migrations).
   - `rating`: `low` (contained in the feature itself), `medium` (other parts of the same service, or a new
     startup or deploy dependency), `high` (other services or consumers, data, or not reversible).
2. **Is it proven that the feature works?** Evidence, not confidence.
   - Which tests are new or changed, and would they fail without the change. Which behavior of the ticket
     has no test.
   - Whether anything shows it ran: the PR's build status (`bkt pr view`), a described manual test, output
     in the description. Don't run the test suite yourself unless the user asks; say that you didn't.
   - `rating`: `proven` (the ticket's behavior is covered by tests that ran green), `partly`, `unproven`.
3. **Can it be done simpler?** With the same quality and design, less of it. Three parts, each `ok` or
   `concern` with the specifics:
   - `footprint`: less code for the same result. Lines and files added against what the ticket needs,
     duplication, an abstraction with one implementation, existing code that already does it.
   - `nfr`: non-functional requirements nobody asked for. Caching, retries, configurability, generality,
     persistence or performance work that the ticket doesn't call for, and what it costs.
   - `scope`: scope creep. Changes that aren't part of the ticket: renames, refactors, unrelated fixes,
     formatting.
   - `rating`: `no` (all three ok), `somewhat`, `yes` (a clearly smaller change would do).

Fewer lines is not the goal by itself: never propose something simpler that gives up correctness, tests or
the design the codebase already follows.

### review.json

Text fields are plain text; `` `code` `` in backticks is the only markup. Every part is always there, an
empty one as an empty list (with its note where it has one).

```json
{
  "pr": { "workspace": "acme", "repo": "billing", "id": 369, "title": "…", "author": "…",
          "source": "feature/x", "target": "main", "head": "<head commit>", "url": "<PR url>" },
  "jira": [{ "key": "BILLING-3227", "summary": "…", "url": "…" }],
  "jiraNote": "only when jira is empty: why (no key, no access)",
  "verdict": { "proposal": "approve | request_changes | comment", "reason": "one line" },
  "assessment": {
    "blastRadius": { "rating": "low | medium | high", "answer": "one or two sentences", "points": ["evidence, one per line"] },
    "proof": { "rating": "proven | partly | unproven", "answer": "…", "points": ["…"] },
    "simpler": { "rating": "no | somewhat | yes", "answer": "…",
                 "footprint": { "state": "ok | concern", "text": "…" },
                 "nfr": { "state": "ok | concern", "text": "…" },
                 "scope": { "state": "ok | concern", "text": "…" } }
  },
  "since": { "text": "re-review only", "items": ["…"] },
  "ticketFit": [{ "heading": "BILLING-3227", "items": [{ "state": "covered | partial | missing | note", "text": "…" }] }],
  "findings": [{
    "n": 1, "severity": "important | minor | nit", "title": "one line",
    "file": "path/from/repo/root.java", "line": 61, "endLine": 63, "side": "new | old",
    "status": "new | open | fixed",
    "explanation": "what is wrong and why it matters",
    "suggestion": { "note": "one line", "from": 61, "to": 61, "with": "the replacement code, exactly as it would be written" },
    "comment": "the comment exactly as it would be posted, in the PR's language"
  }],
  "discussion": [{ "author": "…", "file": "…", "line": 12, "resolved": false, "text": "…", "replies": [{ "author": "…", "text": "…" }] }],
  "discussionNote": "only when discussion is empty",
  "notReviewed": [{ "what": "…", "why": "…" }]
}
```

- **Findings** are numbered from 1; these numbers are what the user refers to. `file` and `line` point at
  the line the comment would be posted on, in the PR's head (`side: "old"` for a removed line, which is
  then read from the merge base). Check them against the worktree, not from memory: the report shows the
  code at exactly that place. `endLine` when the finding is about a range. A finding about the change as a
  whole has no `file`.
- **Suggestion**: give one whenever the fix is concrete enough to write down, with real code in the
  file's own style and indentation. `from`/`to` are the lines it replaces (default: the finding's lines).
  Leave it out when the fix is a design question; don't invent code to fill the field.
- **ticketFit**: the ticket's intent against the change, gaps either way. **notReviewed**: what was
  skipped and why (generated code, lock files, too large, no access).
- No findings: `findings` is `[]` and the verdict proposal is then usually approve.

The page lets the user tick findings, edit the comment texts, pick a verdict and copy an instruction to
paste here. It posts nothing itself.

### Posting, only on the user's instruction

The user answers with something like "post 1 and 3, request changes" or "post 2 as a general comment,
approve", or pastes the instruction the report page made:

```
post 1, 3; request changes
3: <the comment text for finding 3 as the user edited it>
```

A line `N: text` replaces the proposed comment of finding N; findings without one keep theirs. "post
nothing; approve" posts only the verdict. Then:

1. Repeat in one short list exactly what you will post (finding number, file:line or general, text) and the
   verdict. If the instruction is ambiguous (a number that doesn't exist, "the important ones"), ask instead.
2. Post each comment:
   - inline: `bkt pr comment <id> --repo <repo> --workspace <ws> --file <path> --to-line <line> --text "<text>"`
     (`--from-line` for a removed line)
   - general: the same without `--file` and line
   - reply in an existing thread: add `--parent <comment id>`
3. Verdict:
   - approve: `bkt pr approve <id> --repo <repo> --workspace <ws>`
   - request changes: `bkt api /repositories/<ws>/<repo>/pullrequests/<id>/request-changes -X POST`
   - comment only: no verdict call
4. Report `posted` with a message like `2 comments, changes requested`, and show what was posted. If a call
   fails, report `failed` with the reason and list what did and didn't get posted.

## Mode `feedback` (my own PR)

1. From the discussion, take the open reviewer comments (not mine, not resolved), oldest first; also the
   change requests in the activity.
2. Per comment, propose either a code change (what and where, short) or a reply (text in the PR's language),
   numbered. Don't edit files yet.
3. Report `ready` with a message like `4 comments: 3 fixes, 1 reply`, show the numbered list in the terminal
   and wait.
4. Apply fixes only for the numbers the user names, in this worktree. Don't commit, push or reply unless the
   user says so. For a push, the worktree is detached: `git push origin HEAD:<source>`, only when asked.
5. After replies are posted on the user's instruction (same `bkt pr comment ... --parent` as above), report
   `posted`.
