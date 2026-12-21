// Preloaded by the herdr commands (`node --import ./cache.ts stacks.ts`): Node's compile cache, so the
// toggle action and the panel don't strip types and compile every module again on each start. It has to
// run before stacks.ts is loaded, which is why it isn't in stacks.ts itself. Best effort: without it
// everything works, only slower.
import { enableCompileCache } from "node:module";
try { enableCompileCache(); } catch { /* no writable cache dir */ }
