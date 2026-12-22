// The identity of the graph a result was scored on (SPEC §10, #339). It leaves out the snapshot's `subject`: that part
// holds the adapter's hash and settings as they are when the snapshot is loaded, so the same stored graph would look
// changed after an unrelated code edit. Not in lib/snapshot.ts, whose bytes are part of every adapter's hash.
import { createHash } from 'node:crypto';
import type { Snapshot } from '../lib/types.ts';

export function graphSha256(snap: Snapshot): string {
  const { subject: _subject, ...graph } = snap;
  return createHash('sha256').update(JSON.stringify(graph)).digest('hex');
}
