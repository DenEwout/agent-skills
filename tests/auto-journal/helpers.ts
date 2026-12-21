// Test sandbox: a temp HOME (format.ts derives config and state dirs from it), a temp vault and a fake claude.
// Import this before any module that imports format.ts, and import those dynamically.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const HOME = mkdtempSync(join(tmpdir(), "auto-journal-test-"));
process.env.HOME = HOME;
export const VAULT = join(HOME, "vault");
export const CODE = join(HOME, "code", "acme");
mkdirSync(join(CODE, "billing"), { recursive: true });
mkdirSync(join(HOME, ".config", "auto-journal"), { recursive: true });
export const SCOPE = { scope: "acme", codeDirs: [CODE], vault: VAULT, journalDir: "Notes/Work/ACME/Journal", title: "ACME" };
writeFileSync(join(HOME, ".config", "auto-journal", "scopes.json"), JSON.stringify([SCOPE]));

/** A fake `claude` that records its stdin and prints a canned answer, wrapped like `--output-format json`. */
export function fakeClaude(name: string): { set: (answer: unknown) => void; calls: string; out: string } {
  const dir = join(HOME, "fake", name);
  mkdirSync(dir, { recursive: true });
  const bin = join(dir, "claude"), calls = join(dir, "calls.log"), out = join(dir, "answer.json");
  writeFileSync(bin, `#!/bin/sh\ncat >> "${calls}"\necho "---END---" >> "${calls}"\ncat "${out}"\n`);
  chmodSync(bin, 0o755);
  process.env.AUTO_JOURNAL_CLAUDE = bin;
  return {
    set: (answer) => writeFileSync(out, JSON.stringify({ type: "result", is_error: false, result: JSON.stringify(answer) })),
    calls,
    out,
  };
}

/** Local Date on the given day. */
export const at = (day: string, hhmm: string) => {
  const [y, m, d] = day.split("-").map(Number), [h, mi] = hhmm.split(":").map(Number);
  return new Date(y, m - 1, d, h, mi);
};
