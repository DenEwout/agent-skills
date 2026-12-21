---
name: bkt-pr-review
description: Review a Bitbucket Cloud pull request, or work through the feedback on one of my own, in the PR's worktree. Gathers the PR, its discussion and its Jira issue, runs the built-in /code-review against the PR's target branch, publishes a fixed-shape report as a private artifact, then waits; nothing is posted to Bitbucket until the user says what to post. Started by the bkt-pr-reviews herdr panel, or by hand with a PR reference.
argument-hint: "[feedback] <workspace>/<repo>#<id>"
disable-model-invocation: true
---

Thin wrapper around `/code-review` for Bitbucket Cloud PRs. This skill owns the context, the report and the
posting. Finding bugs is `/code-review`'s job: don't add review logic of your own.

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
- Work only in the current directory when it is this PR's worktree (see Setup). Never switch branches or
  check out commits in any other working copy.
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
3. Worktree: the panel starts you in a dedicated, detached worktree under `<clone root>/.pr-reviews/`. Check
   with `git rev-parse --git-common-dir` vs `--git-dir` that the cwd is a linked worktree, then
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
   invoke the `code-review` skill with args `medium origin/<target>`. It reviews the checked-out commit
   against that base. Don't pass `--comment`, `--fix` or any flag that writes somewhere.
2. Collect its findings. Drop nothing silently: if you judge a finding wrong, keep it and say why.
3. Write the report (skeleton below) and publish it as a **private** claude.ai artifact (claude-artifacts
   connector; read its `guide` pages topic first). A re-review republishes the same artifact (slug from the
   previous URL in `show`) with a "Since the last review" block at the top: what changed, which earlier
   findings are fixed or still open.
4. Report `ready` with `--artifact <url>` and a message like `3 findings, nothing posted`.
5. In the terminal: the artifact link, the findings as a numbered list (number, severity, file:line, one
   line), the verdict proposal, and the sentence "Nothing has been posted." Then stop and wait.

### Report skeleton (fixed order, always all six sections)

1. **Header**: repo, PR id and title, author, `source → target`, Jira key and summary, links (PR, Jira).
2. **Verdict proposal**: approve, request changes or comment, in one line with the reason.
3. **Does it do what the ticket asks**: the ticket's intent against the change; gaps either way.
4. **Findings**: numbered from 1, each with severity, `file:line`, explanation, and the proposed comment
   text exactly as it would be posted (in the PR's language). These numbers are what the user refers to.
5. **Existing discussion**: what others already raised (resolved or open), so the user doesn't repeat it.
6. **Not reviewed**: what was skipped and why (generated code, lock files, too large, no access).

If there are no findings, section 4 says so; the verdict proposal is then usually approve.

### Posting, only on the user's instruction

The user answers with something like "post 1 and 3, request changes" or "post 2 as a general comment,
approve". Then:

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
