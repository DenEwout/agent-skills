// A synthetic cache for view tests and --snapshot: made-up repos and people, no real data.
//   node test/sample.ts <dir>     writes <dir>/cache.json and <dir>/reviews/*.json
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fileOf } from "../config.ts";
import type { Cache, PrEntry } from "../poll.ts";
import type { Review } from "../reviews.ts";

export const SAMPLE_NOW = "2026-12-20T12:00:00.000Z";
const ws = "acme";
const pr = (repo: string, id: number, o: Partial<PrEntry> & { need: PrEntry["need"] }): PrEntry => ({
  key: `${ws}/${repo}#${id}`, workspace: ws, repo, id, title: `Change ${id}`, author: { uuid: "{ann}", name: "Ann Author" },
  url: `https://bitbucket.org/${ws}/${repo}/pull-requests/${id}`, source: `feature/ABC-${id}`, target: "main", head: "aaaaaaaaaaaa",
  created_on: "2026-12-01T10:00:00+00:00", updated_on: "2026-12-19T10:00:00+00:00", reviewer: true, ...o,
});

export function sampleCache(): Cache {
  const prs = [
    pr("billing-api", 412, { title: "ABC-3227 Build the reference data for the invoice templates", need: { section: "review", reason: "review requested", since: "2026-12-20T09:00:00+00:00", by: "Ann Author" } }),
    pr("billing-api", 405, { title: "ABC-3190 Retry failed exports", need: { section: "review", reason: "new commits", since: "2026-12-19T15:00:00+00:00", rereview: true, by: "Ann Author" } }),
    pr("portal", 88, { title: "Upgrade the frontend build", author: { uuid: "{bob}", name: "Bob Builder" }, need: { section: "review", reason: "review requested", since: "2026-12-18T08:00:00+00:00", by: "Bob Builder" } }),
    pr("portal", 90, { title: "Fix the date picker in forms", need: { section: "review", reason: "review requested", since: "2026-12-17T08:00:00+00:00" } }),
    pr("legacy-sync", 12, { title: "Old cleanup nobody looked at", need: { section: "review", reason: "review requested", since: "2026-11-02T08:00:00+00:00" } }),
    pr("portal", 91, { title: "Session timeout settings", reviewer: false, need: { section: "mention", reason: "mentioned by Bob", since: "2026-12-20T10:30:00+00:00", by: "Bob Builder" } }),
    pr("specs", 186, { title: "Plan type for customer inventories", author: { uuid: "{me}", name: "Me Myself" }, reviewer: false, need: { section: "mine", reason: "changes requested, 1 comment", since: "2026-12-19T19:00:00+00:00", by: "Cleo Critic" } }),
  ];
  return {
    version: 1, workspace: ws, me: { uuid: "{me}", account_id: "557058:me" }, lastPoll: "2026-12-20T11:58:00.000Z",
    lastSweep: "2026-12-20T11:30:00.000Z", lastAttempt: "2026-12-20T11:58:00.000Z", calls: { hour: "2026-12-20T11", count: 37 },
    prs: Object.fromEntries(prs.map((p) => [p.key, p])), closed: {},
  };
}
export function sampleReviews(): Review[] {
  return [
    { key: "acme/billing-api#405", mode: "review", phase: "started", queuedAt: "2026-12-20T10:00:00Z", promptSent: true, tabId: "w9:t2", paneId: "w9:p2",
      report: { status: "ready", at: "2026-12-20T10:20:00Z", artifact: "https://claude.ai/artifacts/example", message: "3 findings, nothing posted" } },
    { key: "acme/portal#88", mode: "review", phase: "queued", queuedAt: "2026-12-20T11:00:00Z" },
    { key: "acme/portal#90", mode: "review", phase: "failed", queuedAt: "2026-12-20T11:00:00Z", error: "git fetch: could not resolve host" },
  ];
}
export function writeSample(dir: string) {
  mkdirSync(join(dir, "reviews"), { recursive: true });
  writeFileSync(join(dir, "cache.json"), JSON.stringify(sampleCache()));
  for (const r of sampleReviews()) writeFileSync(join(dir, "reviews", fileOf(r.key)), JSON.stringify(r));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) writeSample(process.argv[2] ?? ".");
