import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("the two copies of format.ts are byte-identical", () => {
  const a = readFileSync(join(root, "plugins/beta/journaler/format.ts"));
  const b = readFileSync(join(root, "herdr-plugins/journal/format.ts"));
  assert.ok(a.equals(b), "plugins/beta/journaler/format.ts and herdr-plugins/journal/format.ts differ: copy one over the other");
});
