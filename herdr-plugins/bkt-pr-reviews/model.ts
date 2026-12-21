// What every front end shows, independent of how: sections, items, their status and the actions they offer,
// and the versioned JSON snapshot behind `cli.ts state --json`. Pure: no terminal, file, network or host I/O.
// The terminal view (view.ts) renders from these functions; other programs read snapshot() through `cli.ts state --json`.
import type { Section } from "./derive.ts";
import type { Cache, PrEntry } from "./poll.ts";
import { type AgentState, type Review, type Status, statusOf } from "./reviews.ts";

/** The facts a front end works from. view.ts's State is a superset. */
export interface Data {
  cache: Cache;
  reviews: Record<string, Review>;
  agents: Record<string, AgentState>;
  pollerPid?: number;
  now: number;
  staleDays: number;
}

export const SECTIONS: { id: Section; title: string; icon: "review" | "mention" | "mine"; empty: string }[] = [
  { id: "review", title: "Review requests", icon: "review", empty: "no review requests" },
  { id: "mention", title: "Mentions", icon: "mention", empty: "no unanswered mentions" },
  { id: "mine", title: "My PRs", icon: "mine", empty: "no new feedback on your PRs" },
];

export const isStale = (p: PrEntry, d: Pick<Data, "now" | "staleDays">) =>
  p.need!.section === "review" && d.now - Date.parse(p.need!.since) > d.staleDays * 86_400_000;

/** PRs of a section, the ones that most recently started needing me first. */
export function itemsOf(d: Pick<Data, "cache">, section: Section): PrEntry[] {
  return Object.values(d.cache.prs).filter((p) => p.need?.section === section)
    .sort((a, b) => b.need!.since.localeCompare(a.need!.since) || a.key.localeCompare(b.key));
}

/** Session status, except that a finished report older than what made the PR need me again counts as new. */
export function rowStatus(d: Data, key: string): { status: Status; detail?: string; outdated?: boolean } {
  // no answer from the host yet (panel just opened, session just started) is "unknown", not "gone"
  const st = statusOf(d.reviews[key], key in d.agents ? d.agents[key] : "unknown");
  const since = d.cache.prs[key]?.need?.since;
  const at = d.reviews[key]?.report?.at;
  if ((st.status === "ready" || st.status === "posted") && since && at && at < since)
    return { status: "new", detail: `last report predates the ${d.cache.prs[key]!.need!.rereview ? "new commits" : "new activity"}`, outdated: true };
  return st;
}

export const queueable = (d: Data, key: string) => !["queued", "running"].includes(rowStatus(d, key).status);
/** What S queues: the section's PRs that aren't stale and have no queued or running review. */
export const sectionQueue = (d: Data, section: Section) =>
  itemsOf(d, section).filter((p) => !isStale(p, d) && queueable(d, p.key)).map((p) => p.key);
export const hasSession = (r: Review | undefined) => !!r && (r.phase === "started" || r.phase === "starting");

export type Action = "start" | "focus" | "queue" | "artifact" | "open" | "cleanup";
export function actionsOf(d: Data, key: string): Action[] {
  const r = d.reviews[key];
  // focus needs something to focus: a session the host knows, or one being started
  const out: Action[] = [(r?.session && hasSession(r)) || r?.phase === "starting" ? "focus" : "start"];
  if (queueable(d, key)) out.push("queue");
  if (r?.report?.artifact) out.push("artifact");
  out.push("open");
  if (r) out.push("cleanup");
  return out;
}

// ── JSON snapshot, version 1 ────────────────────────────────────────────────────────────────────
// Stable ids: an item's id is its PR key "<workspace>/<repo>#<id>"; section ids are review, mention, mine.
// Additive changes keep v 1; a renamed or removed field bumps it.
export interface ItemJson {
  id: string; section: Section; repo: string; number: number; title: string; url: string;
  author: string; reason: string; by?: string; since: string; stale: boolean; draft: boolean; rereview: boolean;
  source: string; target: string;
  status: Status; detail?: string; outdated: boolean;
  artifact?: string; worktree?: string; dirty: boolean;
  session: { host: string; name: string; address?: string; command?: string; agent?: string } | null;
  actions: Action[];
}
export interface StateJson {
  v: 1;
  workspace: string;
  me?: string;
  needYou: number;
  poller: {
    running: boolean; pid?: number; lastPoll?: string; lastSweep?: string;
    ageSeconds: number | null; // how old the cache is: seconds since the last successful poll, null before the first
    error?: string; callsThisHour: number; deferred: number;
  };
  sections: { id: Section; title: string; empty: string; count: number; stale: number; items: ItemJson[] }[];
}

export function snapshot(d: Data): StateJson {
  const c = d.cache;
  const item = (p: PrEntry): ItemJson => {
    const r = d.reviews[p.key];
    const st = rowStatus(d, p.key);
    return {
      id: p.key, section: p.need!.section, repo: p.repo, number: p.id, title: p.title, url: p.url,
      author: p.author.name, reason: p.need!.reason, by: p.need!.by, since: p.need!.since, stale: isStale(p, d),
      draft: !!p.draft, rereview: !!p.need!.rereview, source: p.source, target: p.target,
      status: st.status, detail: st.detail, outdated: !!st.outdated,
      artifact: r?.report?.artifact, worktree: r?.worktree, dirty: !!r?.dirty,
      session: r?.session ? { host: r.session.host, name: r.session.name, address: r.session.address, command: r.session.command, agent: d.agents[p.key] } : null,
      actions: actionsOf(d, p.key),
    };
  };
  return {
    v: 1,
    workspace: c.workspace,
    me: c.me?.display_name,
    needYou: Object.values(c.prs).filter((p) => p.need).length,
    poller: {
      running: !!d.pollerPid, pid: d.pollerPid, lastPoll: c.lastPoll, lastSweep: c.lastSweep,
      ageSeconds: c.lastPoll ? Math.max(0, Math.round((d.now - Date.parse(c.lastPoll)) / 1000)) : null,
      error: c.lastError?.message,
      callsThisHour: c.calls.count, deferred: c.deferred ?? 0,
    },
    sections: SECTIONS.map((s) => {
      const items = itemsOf(d, s.id).map(item);
      return { id: s.id, title: s.title, empty: s.empty, count: items.length, stale: items.filter((i) => i.stale).length, items };
    }),
  };
}
