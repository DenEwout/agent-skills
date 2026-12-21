// Naming rules for tidy (specs/herdr-tidy.md, section 1). Pure.
import { basename, dirname } from "node:path";

/** Lowercase ASCII words joined by hyphens: at most 4 words and 32 characters. Dutch stays Dutch. */
export function slugify(text: string, maxWords = 4, maxLen = 32): string {
  const words = text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .split(/\s+/).map((w) => w.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")).filter(Boolean).slice(0, maxWords);
  while (words.length > 1 && words.join("-").length > maxLen) words.pop();
  return words.join("-").slice(0, maxLen).replace(/-+$/, "");
}

/** The title isn't Claude's yet: empty, a shell prompt (`user@host: path`), a shell name or Claude's default. */
export function titleReady(title: string | undefined): boolean {
  const t = (title ?? "").trim();
  if (!t) return false;
  if (/^[\w.-]+@[\w.-]+:/.test(t)) return false;
  return !/^(bash|zsh|sh|fish|claude|claude code|node)$/i.test(t);
}

/** Basenames of a folder and all its parents: `personal`, `acme`, a repo name, ... */
export function folderNames(cwd: string): string[] {
  const out: string[] = [];
  for (let d = cwd; d && d !== dirname(d); d = dirname(d)) out.push(basename(d));
  return out;
}

/** A label nobody chose: empty, a number, `shell`, or the name of the pane's folder or one of its parents. */
export function isDefaultLabel(label: string | undefined, cwd: string): boolean {
  const l = (label ?? "").trim();
  if (!l || /^\d+$/.test(l) || l === "shell") return true;
  return folderNames(cwd).includes(l);
}

export const workspaceLabel = (cwd: string, slug: string) => `${basename(cwd)}: ${slug}`;
