// For the runners that write a row for a failed index and go on with the next item.

import { NotStarted } from './sandbox.ts';

/** Ends the run, with exit 2 and no result, where graph-assay cannot read a store of this adapter's tool: that is no failure of the tool (SPEC
 * §8). index() asks the same and throws, on a tool's first run on an item as NotStarted. Asked before the first item. */
export function needReader(adapter: { needReader?: () => void }) {
  try { adapter.needReader?.(); } catch (e) { console.error(e.message); process.exit(2); }
}

/** The same for a tool that was not started (lib/sandbox.ts): ends the run with exit 2, where the runner catches what index() throws. `tidy` removes its work folder. */
export function stopIfNotStarted(e: unknown, tidy: () => void) {
  if (e instanceof NotStarted) { tidy(); console.error(e.message); process.exit(2); }
}
