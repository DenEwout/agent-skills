// One poll of Bitbucket into the cache (spec: "Poller", steps 1-6). The client is passed in, so tests run it
// against canned responses. Cache I/O is atomic (temp file + rename).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BudgetExhausted, type Bitbucket, type Calls } from "./bitbucket.ts";
import type { Config } from "./config.ts";
import { keyOf } from "./config.ts";
import { deriveNeed, type Event, type Me, type Need, needsOlderActivity, normalizeActivity, type Who } from "./derive.ts";

export interface PrEntry {
  key: string; workspace: string; repo: string; id: number;
  title: string; author: Who; url: string; source: string; target: string; head?: string;
  created_on: string; updated_on: string; draft?: boolean;
  reviewer: boolean;
  activity?: { updated_on: string; events: Event[] };
  need?: Need;
}
export interface Cache {
  version: 1;
  workspace: string;
  me?: Me;
  lastPoll?: string; // last successful poll
  lastSweep?: string;
  lastAttempt?: string;
  repoMark?: string; // newest repo updated_on handled; incremental polls start here
  lastError?: { at: string; message: string };
  deferred?: number; // PRs whose activity waits for budget
  calls: Calls;
  prs: Record<string, PrEntry>;
  closed: Record<string, { state: string; at: string }>; // merged/declined PRs that had a review session
}

export const emptyCache = (workspace: string): Cache => ({ version: 1, workspace, calls: { hour: "", count: 0 }, prs: {}, closed: {} });

export function readCache(path: string, workspace: string): Cache {
  try {
    const c = JSON.parse(readFileSync(path, "utf8"));
    if (c.version === 1 && c.workspace === workspace) return { ...emptyCache(workspace), ...c };
  } catch { /* first run or unreadable: start empty */ }
  return emptyCache(workspace);
}
export function writeCache(path: string, c: Cache) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(c));
  renameSync(tmp, path);
}

const PR_FIELDS = [
  "next", "values.id", "values.title", "values.created_on", "values.updated_on", "values.draft",
  "values.author.uuid", "values.author.account_id", "values.author.display_name", "values.reviewers.uuid",
  "values.source.branch.name", "values.source.commit.hash", "values.destination.branch.name",
  "values.destination.repository.full_name", "values.links.html.href",
].join(",");

function toEntry(ws: string, repo: string, v: any, me: Me): PrEntry {
  return {
    key: keyOf(ws, repo, v.id), workspace: ws, repo, id: v.id, title: v.title ?? "",
    author: { uuid: v.author?.uuid, account_id: v.author?.account_id, name: v.author?.display_name },
    url: v.links?.html?.href ?? `https://bitbucket.org/${ws}/${repo}/pull-requests/${v.id}`,
    source: v.source?.branch?.name ?? "", target: v.destination?.branch?.name ?? "", head: v.source?.commit?.hash,
    created_on: v.created_on, updated_on: v.updated_on, draft: !!v.draft,
    reviewer: (v.reviewers ?? []).some((r: any) => r.uuid === me.uuid),
  };
}

/** Runs `f` over items with at most `n` in flight. */
export async function mapLimit<T>(items: T[], n: number, f: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await f(items[i++]); }));
}

export interface PollResult { cache: Cache; fresh: PrEntry[]; closed: string[] }
export interface PollOptions {
  bb: Bitbucket;
  cfg: Config;
  now: number;
  sweep: boolean;
  tracked?: Set<string>; // PR keys with a review session: when they vanish, find out merged or declined
  log?: (s: string) => void;
  reserve?: number; // calls kept back for sessions and for me (default 10)
}

/**
 * One poll. Never empties the list on failure: PRs are only removed after a listing that succeeded, and on an
 * error the partial result is returned with lastError set and the incremental mark left where it was.
 */
export async function poll(prev: Cache, o: PollOptions): Promise<PollResult> {
  const c: Cache = structuredClone(prev);
  const { bb, cfg } = o;
  const ws = cfg.workspace;
  const log = o.log ?? (() => {});
  const reserve = o.reserve ?? 10;
  const iso = (ms: number) => new Date(ms).toISOString();
  const windowStart = iso(o.now - cfg.sweepDays * 86_400_000);
  const closed: string[] = [];
  c.lastAttempt = iso(o.now);
  try {
    // 0. who am I
    if (!c.me) {
      const u = await bb.get("/user");
      c.me = { uuid: u.uuid, account_id: u.account_id, display_name: u.display_name };
    }
    const me = c.me!;

    // 1. repos changed since the mark (sweep: since the window start)
    const since = o.sweep || !c.repoMark ? windowStart : c.repoMark;
    const repos = (await bb.getAll(`/repositories/${ws}`, { sort: "-updated_on", pagelen: 100, fields: "next,values.slug,values.updated_on" },
      { maxPages: 20, stop: (page) => !page.length || page[page.length - 1].updated_on <= since }))
      .filter((r) => r.updated_on > since);
    const mark = [c.repoMark ?? "", ...repos.map((r) => r.updated_on)].sort().at(-1) || undefined;
    log(`${o.sweep ? "sweep" : "poll"}: ${repos.length} repo(s) changed since ${since}`);

    const vanished = new Set<string>();
    const upsert = (e: PrEntry) => {
      const old = c.prs[e.key];
      c.prs[e.key] = { ...e, activity: old?.activity, need: old?.need, reviewer: e.reviewer || (old?.reviewer ?? false) };
    };

    // 2. per changed repo: all open PRs (reviewer flag from the list; also the mention candidates)
    await mapLimit(repos, 4, async (r) => {
      const values = await bb.getAll(`/repositories/${ws}/${r.slug}/pullrequests`, { q: 'state="OPEN"', pagelen: 50, fields: PR_FIELDS }, { maxPages: 4 });
      const open = new Set<string>();
      for (const v of values) {
        const e = toEntry(ws, r.slug, v, me);
        e.reviewer = (v.reviewers ?? []).some((x: any) => x.uuid === me.uuid); // the list is authoritative here
        open.add(e.key);
        const old = c.prs[e.key];
        c.prs[e.key] = { ...e, activity: old?.activity, need: old?.need };
      }
      for (const [k, p] of Object.entries(c.prs)) if (p.repo === r.slug && !open.has(k)) vanished.add(k);
    });

    // 3. my own open PRs, workspace wide
    const own = await bb.getAll(`/workspaces/${ws}/pullrequests/${encodeURIComponent(me.uuid)}`, { state: "OPEN", pagelen: 50, fields: PR_FIELDS }, { maxPages: 6 });
    const ownKeys = new Set<string>();
    for (const v of own) {
      const repo = (v.destination?.repository?.full_name ?? "").split("/")[1];
      if (!repo) continue;
      const e = toEntry(ws, repo, v, me);
      ownKeys.add(e.key);
      upsert(e);
      vanished.delete(e.key);
    }
    for (const [k, p] of Object.entries(c.prs)) {
      if (p.author.uuid === me.uuid && !ownKeys.has(k)) vanished.add(k);
    }

    // 6 (early). vanished PRs: closed. For ones with a session, find out merged or declined for cleanup.
    for (const k of vanished) {
      const p = c.prs[k];
      delete c.prs[k];
      if (!p || !o.tracked?.has(k)) continue;
      try {
        const r = await bb.get(`/repositories/${ws}/${p.repo}/pullrequests/${p.id}`, { fields: "state" });
        if (r.state && r.state !== "OPEN") { c.closed[k] = { state: r.state, at: iso(o.now) }; closed.push(k); }
        else c.prs[k] = p; // still open (e.g. moved out of the list by a filter): keep it
      } catch (e) {
        if (e instanceof BudgetExhausted) throw e;
        log(`state of ${k}: ${(e as Error).message}`);
        c.prs[k] = p;
      }
    }

    // 4. activity for PRs whose updated_on moved: mine and review requests first, then mention candidates
    const relevant = (p: PrEntry) => p.reviewer || p.author.uuid === me.uuid || p.updated_on >= windowStart;
    const todo = Object.values(c.prs)
      .filter((p) => relevant(p) && p.activity?.updated_on !== p.updated_on)
      .sort((a, b) => Number(b.reviewer || b.author.uuid === me.uuid) - Number(a.reviewer || a.author.uuid === me.uuid) ||
        b.updated_on.localeCompare(a.updated_on));
    let deferred = 0;
    await mapLimit(todo, 4, async (p) => {
      if (bb.remaining() <= reserve) { deferred++; return; }
      const events: Event[] = [];
      await bb.getAll(`/repositories/${ws}/${p.repo}/pullrequests/${p.id}/activity`, { pagelen: 50 }, {
        maxPages: 3,
        stop: (page) => { events.push(...normalizeActivity(page)); return !needsOlderActivity(events, p.head); },
      });
      const cur = c.prs[p.key];
      if (cur) cur.activity = { updated_on: p.updated_on, events: events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 200) };
    });
    c.deferred = deferred;
    if (deferred) log(`${deferred} PR(s) wait for call budget`);

    // 5. derive
    for (const p of Object.values(c.prs)) {
      if (!p.activity) continue; // not fetched yet: keep what we had
      p.need = deriveNeed({ author: p.author, reviewer: p.reviewer, head: p.head, created_on: p.created_on }, p.activity.events, me);
    }
    // keep the cache small: drop PRs that don't involve me and are outside the window
    for (const [k, p] of Object.entries(c.prs))
      if (!p.need && !p.reviewer && p.author.uuid !== me.uuid && p.updated_on < windowStart) delete c.prs[k];

    c.lastPoll = iso(o.now);
    if (o.sweep) c.lastSweep = iso(o.now);
    c.repoMark = mark;
    c.lastError = undefined;
  } catch (e) {
    c.lastError = { at: iso(o.now), message: (e as Error).message };
    log(`poll failed: ${(e as Error).message}`);
  }
  c.calls = bb.calls;
  return { cache: c, fresh: freshNeeds(prev, c), closed };
}

/** PRs that need me now and didn't before, or need me again for a new reason (new commits, new comment). */
export function freshNeeds(prev: Cache, next: Cache): PrEntry[] {
  return Object.values(next.prs).filter((p) => {
    if (!p.need) return false;
    const was = prev.prs[p.key]?.need;
    return !was || was.section !== p.need.section || was.since !== p.need.since;
  });
}
