// The reproduction's pins (pins.env, #10): KEY=value lines, read the same way tools/pins-args reads them.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PINS_FILE = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'pins.env');
const LINE = /^([A-Z][A-Z0-9_]*)=([A-Za-z0-9.:@/_-]+)$/;

/** Every pin in `file`; a line that is neither a comment, blank, nor KEY=value with a plain value throws. */
export function readPins(file = PINS_FILE): Record<string, string> {
  const pins: Record<string, string> = {};
  for (const [i, l] of fs.readFileSync(file, 'utf8').split('\n').entries()) {
    if (!l || l.startsWith('#')) continue;
    const m = LINE.exec(l);
    if (!m) throw new Error(`${file}:${i + 1}: not KEY=value: ${l}`);
    if (m[1] in pins) throw new Error(`${file}:${i + 1}: ${m[1]} is set twice`);
    pins[m[1]] = m[2];
  }
  return pins;
}
