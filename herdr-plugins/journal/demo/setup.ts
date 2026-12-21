// Builds a throwaway journal world for the demo: a vault, a scopes file, an activity log and transcripts,
// all dated today and ending shortly before now. Nothing outside DIR is read or written.
//   node demo/setup.ts DIR [before|after]
// "after" is a day the journaler already wrote (for the panel); "before" has only your own lines (for a
// real journaler run).
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, mode = "after"] = process.argv.slice(2);
if (!dir) { console.error("usage: setup.ts DIR [before|after]"); process.exit(2); }
const skill = join(import.meta.dirname, "..", "..", "..", "plugins", "beta", "skills", "journal", "SKILL.md");

const now = new Date();
const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
const mins = Math.floor((now.getHours() * 60 + now.getMinutes()) / 15) * 15;
const base = Math.max(0, mins - 210); // the demo day starts 3h30 before now
const at = (m: number) => new Date(midnight.getTime() + (base + m) * 60_000);
const hm = (m: number) => { const d = at(m); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const today = day(now), yesterday = day(new Date(midnight.getTime() - 12 * 3600_000));

const home = join(dir, "home"), vault = join(dir, "vault"), journal = join(vault, "Notes", "Work", "ACME", "Journal");
const code = join(dir, "code", "acme"), tr = join(dir, "tr"), state = join(home, ".local", "state", "auto-journal", "acme");
for (const d of [join(home, ".local", "state", "herdr", "plugins", "journal"), state]) rmSync(d, { recursive: true, force: true });
for (const d of [join(home, ".config", "auto-journal"), state, journal, join(code, "billing"), join(code, "atlas"), tr]) mkdirSync(d, { recursive: true });

writeFileSync(join(home, ".config", "auto-journal", "scopes.json"), JSON.stringify(
  [{ scope: "acme", codeDirs: [code], vault, journalDir: "Notes/Work/ACME/Journal", title: "ACME demo" }], null, 2));

const todos = "## Open todos\n\n```dataview\nTASK\nFROM \"Notes/Work/ACME/Journal\"\nWHERE !completed\n```\n";
const front = (d: string) => `---\ntype: daily\nscope: acme\ndate: ${d}\n---\n\n# ${d} — ACME\n\n`;
writeFileSync(join(journal, `${yesterday}-daily.md`), `${front(yesterday)}## Notes

- Sprint review went fine, the DOCS demo is moved to next week
- [ ] Send the Azure cost overview to [[Robin]]
- [x] Renew the SQL test licence ✅ ${yesterday}

## Time

- [duration:: 2h] [ticket:: BILLING-2850] — 09:00-11:00 sprint review and prep
- [duration:: 1h30] [ticket:: BILLING-2874] — 13:00-14:30 Terraform cleanup for the test cluster

**Total: 3h30**

${todos}`);

const own = { note: "- Standup: [[Robin]] is out tomorrow", time: `- [duration:: 30min] — ${hm(0)}-${hm(30)} standup and planning` };
const note = mode === "before" ? `${front(today)}## Notes

${own.note}

## Time

${own.time}

**Total: 30min**

${todos}` : `${front(today)}## Notes

${own.note}
- BILLING-2881: DOCS migration fails (tempRecordId null) only after a SQL restart, because the connection pool hands out stale connections ^auto-hy0oov
  - Fix: validationQuery in SQL_DS.xml to evict stale connections, PR opened ^auto-wmfpxq
  - Prod datasource config can't be changed without [[Sam]] (prod access) ^auto-dhocol
- Atlas PR 412 (GeoJSON export): CRS missing in output, no test for empty layers ^auto-p7c0a7
- [ ] Ask [[Sam]] to requeue the failed nightly batches in prod (BILLING-2881) ^auto-hr0p6r

## Time

${own.time}
- [duration:: 45min] [ticket:: BILLING-2881] — ${hm(30)}-${hm(60)}, ${hm(75)}-${hm(90)} Fix stale SQL connections in DOCS migration ^auto-6bp9ys
- [duration:: 15min] — ${hm(60)}-${hm(75)} Review atlas PR 412 GeoJSON export ^auto-qosdka
- [duration:: 30min] [ticket:: BILLING-2881] — ${hm(120)}-${hm(150)} Open the PR for the validation query ^auto-k2m9qa

**Total: 2h** (30min confirmed, ~1h30 estimated)

${todos}`;
writeFileSync(join(journal, `${today}-daily.md`), note);

// two sessions: a on BILLING-2881, b reviewing a PR in between; the last stretch has no entry yet (a gap)
type Turn = [number, "user" | "assistant", string, string?];
const a: Turn[] = [
  [32, "user", "The DOCS migration fails intermittently with tempRecordId null. Investigate BILLING-2881."],
  [36, "assistant", "Reproduced: only after a SQL restart. The connection pool hands out a stale connection.", "mvn -pl docs test"],
  [47, "user", "Ok, what's the fix?"],
  [50, "assistant", "Add a validation query to SQL_DS.xml so stale connections are evicted. I can't change the prod datasource config; that needs Sam with prod access."],
  [77, "user", "Implement the validation query and a test"],
  [86, "assistant", "Done. Added validationQuery and a test that simulates a stale connection. Tests pass.", "mvn -pl docs verify"],
  [122, "user", "Open the PR for BILLING-2881. I still need to ask Sam to requeue the failed nightly batches in prod."],
  [128, "assistant", "PR opened: BILLING-2881 validation query. Requeueing in prod needs Sam."],
  [138, "user", "thanks"],
  [167, "user", "Address the review comment on the BILLING-2881 PR: rename the validation query property"],
  [171, "assistant", "Renamed and pushed."],
  [184, "user", "Also update the changelog entry"],
  [186, "assistant", "Changelog updated."],
];
const b: Turn[] = [
  [62, "user", "Review PR 412 on atlas: the new GeoJSON export"],
  [66, "assistant", "Two issues: missing CRS in the output, and no test for empty layers.", "gh pr diff 412"],
  [70, "user", "Write the review comments"],
  [72, "assistant", "Posted 2 review comments on PR 412."],
];
const transcript = (turns: Turn[]) => turns.map(([m, type, text, cmd]) => JSON.stringify({
  type, timestamp: at(m).toISOString(),
  message: { content: type === "user" ? text : [{ type: "text", text }, ...(cmd ? [{ type: "tool_use", name: "Bash", input: { command: cmd } }] : [])] },
})).join("\n") + "\n";
writeFileSync(join(tr, "a.jsonl"), transcript(a));
writeFileSync(join(tr, "b.jsonl"), transcript(b));
const prompts = (turns: Turn[], id: string, repo: string, branch: string) => turns.filter((t) => t[1] === "user")
  .map(([m]) => ({ ts: at(m).toISOString(), event: "prompt", session_id: id, cwd: join(code, repo), branch, transcript_path: join(tr, `${id}.jsonl`) }));
const log = [...prompts(a, "a", "billing", "feature/BILLING-2881-migration-fix"), ...prompts(b, "b", "atlas", "main")]
  .sort((x, y) => x.ts.localeCompare(y.ts));
writeFileSync(join(state, `${today}.jsonl`), log.map((l) => JSON.stringify(l)).join("\n") + "\n");

// claude for the demo: your real claude (and login), but the input box writes into the demo vault only.
// The run starts in the demo vault and gets no other folder, so headless claude can't edit anywhere else.
const real = process.env.HOME ?? "";
writeFileSync(join(dir, "claude"), `#!/bin/sh
# Demo stand-in for claude. Journaler calls pass straight through; the input box gets the journal skill
# of this branch with the demo vault as the acme vault.
export HOME='${real}'
case "$2" in
  "/journal acme "*)
    text="\${2#/journal acme }"
    exec claude -p "Log this to today's acme daily note: $text" --model sonnet --permission-mode acceptEdits \\
      --append-system-prompt "This is a demo run. The acme vault is '${vault}' and its journal folder is '${journal}', whatever other instructions say about vault locations. Only read and write inside '${vault}'. Follow these skill instructions, scope acme:
$(cat '${skill}')" ;;
  *) exec claude "$@" ;;
esac
`);
chmodSync(join(dir, "claude"), 0o755);
console.log(`${today} ${hm(0)}-${hm(195)}`);
