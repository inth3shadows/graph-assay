// The reproduction's pins (pins.env, #10): KEY=value lines, read the same way tools/pins-args reads them.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINS_FILE = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'pins.env');
const LINE = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9.:@/_-]+)$/;

/** Every pin in `file`; a line that is neither a comment, blank, nor KEY=value with a plain value throws. */
export function readPins(file = PINS_FILE): Record<string, string> {
  const pins: Record<string, string> = {};
  const text = fs.readFileSync(file, 'latin1');
  // printable ASCII and newlines only, as tools/pins-args requires (round 2, B1)
  if (/[^\x20-\x7e\n]/.test(text)) throw new Error(`${file}: holds a byte that is not printable ASCII`);
  for (const [i, l] of text.split('\n').entries()) {
    if (!l || l.startsWith('#')) continue;
    const m = LINE.exec(l);
    if (!m) throw new Error(`${file}:${i + 1}: not KEY=value: ${l}`);
    if (m[1] in pins) throw new Error(`${file}:${i + 1}: ${m[1]} is set twice`);
    pins[m[1]] = m[2];
  }
  return pins;
}
