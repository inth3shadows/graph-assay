// For the runners that write a row for a failed index and go on with the next item.

/** Ends the run, with exit 2 and no result, where graph-assay cannot read a store of this adapter's tool: that is no failure of the tool (SPEC
 * §8). index() asks the same and throws, which such a runner takes for a failed index. Asked before the first item. */
export function needReader(adapter: { needReader?: () => void }) {
  delete process.env.GRAPH_ASSAY_READER_TIME; // oracle/run.sh's, which has asked by then; one left in the caller's shell would skip the question
  try { adapter.needReader?.(); } catch (e) { console.error(e.message); process.exit(2); }
}
