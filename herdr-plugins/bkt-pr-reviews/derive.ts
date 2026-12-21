// What needs my input, derived from Bitbucket data only (spec: "Needs-input rules"). Pure.
//
// Verified against Bitbucket Cloud on 2026-12-20:
// - A mention is `@{<account_id>}` in a comment's content.raw (the html has <span class="ap-mention" ...>).
// - GET .../pullrequests/{id}/activity lists, newest first, entries keyed `update` (with source.commit.hash and
//   date, one per PR change incl. pushes), `comment` (with content.raw, user, created_on, deleted),
//   `approval` and `changes_requested` (date, user).
// - A PR's updated_on moves on comments, so the activity can be cached per PR by updated_on.

export interface Me { uuid: string; account_id: string; display_name?: string }
export interface Who { uuid?: string; account_id?: string; name?: string }

/** One activity entry, trimmed to what the rules need. `at` is ISO 8601. */
export interface Event {
  kind: "update" | "comment" | "approval" | "changes_requested";
  at: string;
  by?: Who;
  hash?: string; // update: source commit at that moment
  mentions?: string[]; // comment: account ids mentioned
}

/** Account ids mentioned in a comment body (`@{557058:…}`), in order, without duplicates. */
export function mentionsIn(raw: string | undefined | null): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const m of raw.matchAll(/@\{([^{}\s]+)\}/g)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

const who = (u: any): Who | undefined =>
  u ? { uuid: u.uuid, account_id: u.account_id, name: u.display_name ?? u.nickname } : undefined;

/** Bitbucket activity values → events, newest first. Unknown entries and deleted comments are dropped. */
export function normalizeActivity(values: any[]): Event[] {
  const out: Event[] = [];
  for (const v of values ?? []) {
    if (v.update) {
      out.push({ kind: "update", at: v.update.date, by: who(v.update.author), hash: v.update.source?.commit?.hash });
    } else if (v.comment) {
      const c = v.comment;
      if (c.deleted) continue;
      out.push({ kind: "comment", at: c.created_on, by: who(c.user), mentions: mentionsIn(c.content?.raw) });
    } else if (v.approval) {
      out.push({ kind: "approval", at: v.approval.date, by: who(v.approval.user) });
    } else if (v.changes_requested) {
      out.push({ kind: "changes_requested", at: v.changes_requested.date, by: who(v.changes_requested.user) });
    }
  }
  return out.filter((e) => e.at).sort((a, b) => b.at.localeCompare(a.at));
}

export const isMe = (w: Who | undefined, me: Me) =>
  !!w && ((!!w.uuid && w.uuid === me.uuid) || (!!w.account_id && w.account_id === me.account_id));

/** Short commit hashes from the list endpoint and full ones elsewhere: compare on the common prefix. */
export const sameCommit = (a?: string, b?: string) =>
  !!a && !!b && (a.length <= b.length ? b.startsWith(a) : a.startsWith(b));

/**
 * When the current head commit first showed up on the PR: the oldest update that carries it. Undefined when
 * no update in the (possibly truncated) activity carries it.
 */
export function headSince(events: Event[], head: string | undefined): string | undefined {
  let at: string | undefined;
  for (const e of events) if (e.kind === "update" && sameCommit(e.hash, head) && (!at || e.at < at)) at = e.at;
  return at;
}

export type Section = "review" | "mention" | "mine";
export interface Need {
  section: Section;
  reason: string; // short, lowercase: "review requested", "new commits", "mentioned by Sam", "2 comments"
  since: string; // when it started needing me
  rereview?: boolean;
  by?: string; // who triggered it, display name
}
export interface PrFacts {
  author?: Who;
  reviewer: boolean; // I'm on the reviewer list
  head?: string;
  created_on: string;
}

const latest = (events: Event[], f: (e: Event) => boolean) => events.find(f)?.at; // events are newest first

/**
 * The needs-input rules. "My last action" is the latest of my approval, change request or comment.
 * - My PRs: a reviewer commented or requested changes after my last comment or push.
 * - Review requests: I'm a reviewer and my last action is older than the latest commit, or I never acted.
 * - Mentions: a comment mentions me and I haven't commented after it.
 * One PR lands in one section; the order above decides.
 */
export function deriveNeed(pr: PrFacts, events: Event[], me: Me): Need | undefined {
  const mine = isMe(pr.author, me);
  const headAt = headSince(events, pr.head);
  const myComment = latest(events, (e) => e.kind === "comment" && isMe(e.by, me));

  if (mine) {
    // my push: the head appeared through an update made by me (or the author, which is me)
    const cutoff = [myComment, headAt].filter(Boolean).sort().at(-1) ?? "";
    const feedback = events.filter((e) =>
      (e.kind === "comment" || e.kind === "changes_requested") && !isMe(e.by, me) && e.at > cutoff);
    if (!feedback.length) return undefined;
    const changes = feedback.some((e) => e.kind === "changes_requested");
    const comments = feedback.filter((e) => e.kind === "comment").length;
    const reason = [changes ? "changes requested" : "", comments ? `${comments} comment${comments === 1 ? "" : "s"}` : ""]
      .filter(Boolean).join(", ");
    const oldest = feedback[feedback.length - 1];
    return { section: "mine", reason, since: oldest.at, by: feedback[0].by?.name };
  }

  if (pr.reviewer) {
    const myLast = latest(events, (e) => (e.kind === "comment" || e.kind === "approval" || e.kind === "changes_requested") && isMe(e.by, me));
    if (!myLast) return { section: "review", reason: "review requested", since: pr.created_on, by: pr.author?.name };
    if (headAt && headAt > myLast) return { section: "review", reason: "new commits", since: headAt, rereview: true, by: pr.author?.name };
  }

  const mention = events.find((e) => e.kind === "comment" && !isMe(e.by, me) && e.mentions?.includes(me.account_id));
  if (mention && !(myComment && myComment > mention.at)) {
    return { section: "mention", reason: `mentioned by ${firstName(mention.by?.name)}`, since: mention.at, by: mention.by?.name };
  }
  return undefined;
}

const firstName = (n?: string) => (n ? n.split(" ")[0] : "someone");

/**
 * Whether more activity pages could change the outcome. With newest-first pages, the decision needs to see
 * the push of the current head (an older update with another hash) and, for "never acted", the whole history.
 */
export function needsOlderActivity(events: Event[], head: string | undefined): boolean {
  return !events.some((e) => e.kind === "update" && e.hash && !sameCommit(e.hash, head));
}
