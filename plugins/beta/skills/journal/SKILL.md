---
name: journal
description: Form or update today's daily log, a single per-scope file combining freeform notes and a time-tracking summary in the relevant Obsidian vault. Writes directly, no confirmation step. Dictated input is written as the user's own lines; inferred entries are marked as auto-written. With no arguments it brings the log up to date from the scope's activity log (all sessions of the scope inside Herdr, TUI or desktop app). Use when the user wants to log what they did today, record time spent, or proactively when the user wraps up a session of substantive work on a client/project.
argument-hint: [ scope? ] [ note or time entry ]
---

Form a **daily log** inside the relevant Obsidian vault: one file per scope per day that holds both freeform notes and a
time-tracking summary for that day.

Maintain a clean, consistent structure in a dedicated folder. **Do not** try to fit into or edit the
pre-existing notes outside that structure.

The log is also written automatically by the auto-journal journaler (`journaler/run.ts` in this plugin), every 15 minutes
while Claude sessions of the scope run inside Herdr (the herdr TUI or the Herdr desktop app). This skill and the journaler share the same file and the same rules.

## Where the daily log goes

The scope decides the vault and folder. Use the `# Context` map that is already in your context through the user's global
`CLAUDE.md` (`docs/context.md`). Don't read config files for it: headless runs may not be allowed to read outside the
working directory.

- If the first argument is a scope name from that map (for example `acme`), that's the scope; the rest is the input.
- Otherwise infer the scope from the working directory: a code group dir, or a vault. A vault that belongs to one scope
  means that scope; when a vault holds several scopes, only the input can decide.
- If it's still unclear: ask once when someone can answer. In a headless run (`claude -p`), write nothing and say why.

Inside the scope's notes folder, use a dedicated `Journal/` folder with one `<YYYY-MM-DD>-daily.md` file per day. For
a scope `acme` with notes in `Notes/Work/ACME` that is `Notes/Work/ACME/Journal/` in its vault.

## Ownership: `^auto-` markers

Every line written by inference (by the journaler, or by you when you infer it) ends with an Obsidian block id:
`^auto-<6 lowercase letters or digits>`, unique within the file.

- Lines **without** a marker are the user's: typed in Obsidian or dictated. Never change, move or delete them.
- Lines **with** a marker may be rewritten, merged or deleted by the journaler or by you.
- Deleting the marker in Obsidian adopts the line. For a time entry it also means the estimate is confirmed.
- Input the user dictated (this skill's arguments) is written **without** a marker: it's theirs.
- Anything you inferred yourself (durations, what was done, what mattered) gets a marker.

## Write behavior

Write directly. No draft, no confirmation step.

Create the folder or file if it doesn't exist. **Always read the file first if it exists** and never overwrite it blindly:
add to the right section with a targeted edit, don't duplicate a statement that's already there, and don't touch lines
outside the ones you add or the marked lines you replace. The journaler may write the same file at any moment, so keep
edits small and re-read before a second edit.

## File structure

````markdown
---
type: daily
scope: acme
date: 2026-07-01
---

# 2026-07-01 — ACME

## Notes

- Root-caused the intermittent DOCS `tempRecordId` failure with [[Robin]]: only reproduces after a DB restart, so
  likely a stale connection-pool entry. ^auto-k3v9qa
- [ ] Add the validation query to `SQL_DS.xml`
- [[Sam]]'s import batch is about half done; the nightly failures all trip on storage.

## Time

- [duration:: 2h] [ticket:: BILLING-2881] — 09:00-11:00 migration bug fix
- [duration:: 1h15] [ticket:: BILLING-2890] — 11:00-11:45, 13:00-13:30 review of the export PR ^auto-x81bfe

**Total: 3h15** (2h confirmed, ~1h15 estimated)

## Open todos

```dataview
TASK
FROM "Notes/Work/ACME/Journal"
WHERE !completed
```
````

Conventions:

- **Notes and Time are different. Don't restate one in the other.** Notes = what happened and what was decided
  (findings, root causes, blockers, follow-ups, people). Time = the billable breakdown. "Reviewed a PR" is a Time entry,
  not a note, unless there's a finding worth keeping.
- Notes: terse, one line per finding, flat bullets (nest only when a point truly belongs under another).
  `[[wiki-link]]` people and proper-noun entities; leave Jira keys and URLs inline.
- `date` in the frontmatter is a plain YAML property (single colon: `date: 2026-07-01`), separate from the `::` inline
  fields in the body.
- Time entries are Dataview inline fields, one bullet per entry, newest last, in exactly this shape (the journaler and
  the journal panel write and parse the same one):

  ```
  - [duration:: 45min] [ticket:: BILLING-2900] — 14:00-14:45 call with [[Sam]] about prod access
  - [duration:: 1h] — code review
  - [duration:: 1h15] [ticket:: BILLING-2881] — 09:00-09:45, 13:00-13:30 migration bug fix ^auto-x81bfe
  ```

  `[duration:: X]`, then `[ticket:: KEY]` only when there is one, then a single ` — ` (space, em dash, space), then the
  clock range(s) comma separated when known, then the description. Nothing else on the line apart from a trailing
  `^auto-` marker on estimated entries.
- Durations: time is logged in 15-minute slots on the clock (09:00, 09:15, ...), so durations are multiples of 15
  minutes. Normalize whatever was given (`45min`, `2h`, `1h30m`, a `14:00-16:00` clock range) into one value written as
  `45min`, `2h` or `1h30`. When a clock range was given, keep it before the description, since the journaler uses it to
  know which slots are taken.
- Description: short (2 to 6 words), lowercase start, no trailing period, and no ticket key when `[ticket:: KEY]` is
  present. A Jira key in the input moves into `[ticket:: KEY]`. Keep the user's wording otherwise.
- Estimated entries (marked) always carry their clock ranges. They're the journaler's estimates from agent activity; the
  user confirms them by removing the marker (in Obsidian or in the journal panel).
- `**Total: <sum>**` sums all `[duration:: ...]` values. When some entries are estimated (marked), add the split:
  `**Total: 3h15** (2h confirmed, ~1h15 estimated)`. With nothing estimated it's just `**Total: 3h15**`. Recompute it
  whenever the Time section changes. It's structural: neither yours nor the user's.
- Action items in Notes are checkbox bullets (`- [ ] ...`), not plain bullets, so Dataview task queries pick them up. Only
  for something explicitly left for the user (the human) to do: no suggestions, no agent follow-ups. Completed ones get
  flipped to `- [x] ... ✅ <YYYY-MM-DD>`, matching the done-date convention used elsewhere in these vaults. Never uncheck
  or delete a checked task.
- `## Open todos` is the last section of every daily log: a Dataview `TASK` query over the scope's `Journal/` folder
  showing all still-open checkboxes across the daily notes. Use the vault-relative path of that scope's `Journal/`
  folder in the `FROM` clause (the example above shows the ACME one). It's a rendered query, so never write todo items
  into this section by hand; add it verbatim when creating a new daily file and leave it alone on updates.

## Forming or updating the log

1. **Parse the input.** A duration (`2h`, `45min`) or clock range (`14:00-16:00`) with a description is a Time entry; a
   Jira key in it becomes `[ticket:: KEY]`. Other free text is a note; "todo", "I need to", "remind me" make it a
   `- [ ]` task, written as a top-level bullet directly under `## Notes`, never nested. Keep the user's wording; fix only
   obvious typos.
2. **No arguments:** bring the log up to date from the scope's activity log, which covers every session inside Herdr (TUI or desktop app) of the
   scope, not just this one. Run the journaler for the scope and wait for it:
   `node <this skill's base directory>/../../journaler/run.ts --cwd "$PWD" --final`
   (or `--scope <name>`). It writes the estimated time entries and notes itself. If it reports that there is no scope or
   no activity log (sessions outside Herdr, or `~/.config/auto-journal/scopes.json` missing), draft from this session
   instead and write those entries **marked**. If the work spanned more than one scope, do this per scope.
3. **Write it** per the write behavior above: notes under `## Notes`, time entries under `## Time`, Total recomputed.
   Dictated lines unmarked, inferred lines marked.
4. **Report.** For dictated input, print one short line with the entry as written and nothing else: the journal panel
   shows it as "Logged: ...". A time entry as `<duration> <ticket> <ranges> <text>`, e.g. `45min BILLING-2900 call with
   Sam`; a note or task as its text, e.g. `todo: ask Sam for prod access`. For a no-argument run, report the file path
   and the lines written in one or two lines, so the user can fix them in Obsidian.
