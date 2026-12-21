# agent-skills

A personal [Claude Code](https://docs.claude.com/en/docs/claude-code) plugin marketplace (`denewout-skills`). It ships two plugins: **core** (stable skills) and **beta** (experimental, in-progress skills not yet promoted to core).

## Install

```bash
# Add the marketplace, then install whichever plugin(s) you want
/plugin marketplace add https://github.com/DenEwout/agent-skills
/plugin            # install "core" and/or "beta"
/reload-plugins    # apply
```

For local development, point the marketplace at the checkout instead:

```bash
/plugin marketplace add /path/to/agent-skills
```

## Core

| Skill | Invocation | Purpose |
|-------|------------|---------|
| `htmldoc` | user + model | Render documentation as a standalone, fully offline HTML file. |
| `spar` | user only | Entrypoint (`/core:spar`) that launches a sparring session. |
| `sparring` | model-invocable | Interrogate an idea or plan with tough, adversarial questions. |

### htmldoc

Produces a single self-contained HTML file with Pico CSS, highlight.js syntax
highlighting, a dark-mode toggle, and Mermaid diagrams — all inlined, so the
output works offline (~3.6MB per file).

The template is split into a fixed `header.html` and `footer.html`. Generating a
doc is pure concatenation: the model writes only the body fragment, then assembles
`header + content + footer` into `docs/<name>.html` in the working directory. The
large template files never enter the model's context.

### spar / sparring

`spar` is a thin, user-only launcher (`disable-model-invocation: true`) for
`sparring`, which challenges a decision or plan with adversarial questions and
offers alternatives. The split keeps `spar` explicitly user-triggered while
`sparring` stays available for Claude to invoke automatically.

## Beta

| Skill | Invocation | Purpose |
|-------|------------|---------|
| `journal` | user + model | Form/update today's daily log, one per-scope file combining freeform notes and a time-tracking summary, in the relevant Obsidian vault. Writes directly; inferred lines carry an `^auto-` marker. |
| `bkt-pr-review` | user only | Review a Bitbucket Cloud PR (or work through feedback on your own) in its worktree: PR, discussion and Jira as context, built-in `/code-review` against the target branch, a fixed-shape report as a private artifact. Posts nothing until told what to post. |

The journal skill reads vault locations from the `# Context` section of the
user's global `CLAUDE.md` (which points to `docs/context.md`) rather than
hardcoding paths, and routes entries by scope (one per client or project)
to the matching vault already in use there.

### Auto-journal

Beta also ships hooks that keep the daily log up to date while you work in
Herdr, either the herdr TUI or the Herdr desktop app. Design: [specs/auto-journal.md](specs/auto-journal.md).

- `UserPromptSubmit`, `Stop` and `SessionEnd` hooks append to an activity log in
  `~/.local/state/auto-journal/<scope>/<date>.jsonl`. Only top-level interactive
  sessions inside Herdr count: the herdr TUI (`HERDR_ENV=1`) or a desktop app
  terminal (`HC_TERMINAL_ID` set). Headless runs, subagents and anything with
  `AUTO_JOURNAL_SKIP=1` are ignored. The hooks need a `node` of 23.6 or newer on PATH;
  without one the hook does nothing and the session isn't disturbed.
- On `Stop`, at most once per 15 minutes per scope (and always on `SessionEnd`),
  the hook starts the journaler detached: `plugins/beta/journaler/run.ts`. It
  marks worked 15-minute slots, asks Sonnet (`claude -p`) which ticket or task
  each open slot belongs to and what's worth a note, and writes the daily note.
  Durations and `**Total**` are computed by the script. Lines it writes end in
  `^auto-…`; unmarked lines are yours and are never changed.

Requirements: Node 24 (runs the TypeScript directly), `flock` (util-linux),
`claude` on `PATH`. Installing the beta plugin installs the hooks; nothing
happens until a scope is configured.

Configure scopes in `~/.config/auto-journal/scopes.json`. A session is logged
when its working directory is inside one of the scope's `codeDirs` (the longest
match wins). `journalDir` is relative to `vault` and is also the `FROM` path of
the Open todos query.

```json
[
  { "scope": "acme", "codeDirs": ["~/code/acme"], "vault": "~/vault",
    "journalDir": "Notes/Work/ACME/Journal", "title": "ACME" },
  { "scope": "oss", "codeDirs": ["~/code/oss"], "vault": "~/vault",
    "journalDir": "Notes/OSS/Journal", "title": "Open source" }
]
```

Run the journaler by hand, see what it would send, or read its log:

```bash
node plugins/beta/journaler/run.ts --scope acme            # --final waits for a running one
node plugins/beta/journaler/run.ts --scope acme --dry-run  # print the prompt, write nothing
tail ~/.local/state/auto-journal/acme/journaler.log
```

Tests: `node --test tests/auto-journal/*.test.ts`. They run against temp dirs
and a fake `claude`. `plugins/beta/journaler/format.ts` and
`herdr-plugins/journal/format.ts` must stay byte-identical; a test checks it.

`bkt-pr-review` is started by the `bkt-pr-reviews` herdr panel (below) as
`/beta:bkt-pr-review <workspace>/<repo>#<id>` or `/beta:bkt-pr-review feedback ...`, or by hand. It needs:

- the `bkt` CLI (0.31 or later), authenticated against Bitbucket Cloud
  (`bkt auth status`);
- the third-party `bkt` plugin for Claude Code: `/plugin marketplace add avivsinai/skills-marketplace`, then
  install `bkt@avivsinai-marketplace`;
- the Atlassian (Jira) and claude-artifacts connectors in the session.

## herdr plugins

Plugins for [herdr](https://herdr.dev), installed from their own subfolder with
`herdr plugin install DenEwout/agent-skills/herdr-plugins/<name> --ref <tag>`. They need herdr 0.9.1 or later
and Node 23.6 or newer on the system PATH, because the herdr server doesn't use the shell's PATH
(TypeScript runs directly, no build step, no dependencies; commands call plain `node`).

| Plugin | Purpose |
|--------|---------|
| `bkt-pr-reviews` | View (herdr TUI side panel, Herdr desktop app via `hc`, or any terminal through `bin/bkt-pr-reviews`) with the Bitbucket Cloud PRs that need you (review requests, mentions, feedback on your PRs), kept current by a read-only background poller; queue review sessions running `bkt-pr-review` and open their reports. Needs `bkt` and the prerequisites of `bkt-pr-review`. See [its README](herdr-plugins/bkt-pr-reviews/README.md). |
| `journal` | Side panel with the daily note of the workspace's scope: confirm estimated time, fill gaps, check off todos, log a line through `/journal`. See [its README](herdr-plugins/journal/README.md). |
| `stacks` | Side panel with the docker compose stacks on this machine, attributed to the sessions that started them: stop them, remove orphans. Pairs with the `herdr-tidy` Claude Code plugin. See [its README](herdr-plugins/stacks/README.md). |

## Layout

```
.claude-plugin/marketplace.json   # marketplace manifest
plugins/core/
  .claude-plugin/plugin.json      # plugin manifest
  skills/
    htmldoc/    SKILL.md + header.html + footer.html
    spar/       SKILL.md
    sparring/   SKILL.md
plugins/beta/
  .claude-plugin/plugin.json      # plugin manifest
  hooks/        hooks.json + activity.ts (auto-journal activity log)
  journaler/    run.ts (the journaler) + format.ts (contract with the popup)
  skills/
    journal/        SKILL.md
    bkt-pr-review/  SKILL.md
plugins/herdr-tidy/               # hooks: pane naming, compose stacks per session
herdr-plugins/                    # herdr plugins, one folder each; UI.md is their shared UI guide
  journal/          side panel for the daily log
  bkt-pr-reviews/   herdr-plugin.toml + bin/ launcher + TypeScript sources + test/
  stacks/           side panel for docker compose stacks
tests/                            # node:test suites (auto-journal, herdr-tidy)
specs/                            # design specs
```

## License

MIT — see [LICENSE](LICENSE).
