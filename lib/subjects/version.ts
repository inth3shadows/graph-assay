import * as fs from 'node:fs';

// What an adapter's version() found out: the version, or the reason there is none (#138). version() keeps
// returning the bare string or null; versionInfo() is the same read with the reason, which repro.ts records.
export type VersionInfo = { version: string | null; error?: string };

// The first non-blank line (git's `fatal: ...` headline) and the last two, so a long message keeps both what failed and its hint.
const tail = (s: unknown) => {
  const lines = String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return [...new Set(lines.length > 3 ? [lines[0], ...lines.slice(-2)] : lines)].join(' | ').slice(0, 400);
};

// A spawn ENOENT for a file that exists means its #! interpreter is missing (a removed venv), not the file (#162): the
// interpreter's path, or null when it is not a #! script or the interpreter exists (the ENOENT is then something else, e.g. a missing cwd).
const missingInterpreter = (e: Error & { code?: string; path?: string }) => {
  if (e.code !== 'ENOENT' || !e.path?.includes('/')) return null;
  let head = '';
  try { const fd = fs.openSync(e.path, 'r'); try { const b = Buffer.alloc(256); head = b.toString('utf8', 0, fs.readSync(fd, b, 0, 256, 0)); } finally { fs.closeSync(fd); } } catch { return null; }
  const interp = head.startsWith('#!') ? head.slice(2).split('\n')[0].trim().split(/\s+/)[0] : '';
  return interp && !fs.existsSync(interp) ? interp : null;
};
// A link whose target is gone exists as a path: say so, rather than that it is missing.
const dangling = (p: string) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** The outcome of a spawnSync of `what` (a command line, for the message): the first match of `pattern` in stdout (all of it with none), else why not. */
export function versionOf(r: { status: number | null; signal?: string | null; error?: Error; stdout?: unknown; stderr?: unknown }, what: string, pattern: RegExp | null = null): VersionInfo {
  if (r.error) {
    const interp = missingInterpreter(r.error);
    return { version: null, error: `${what}: ${interp ? `its interpreter ${interp} ${dangling(interp) ? 'is a link to a missing file' : 'is missing'} (${r.error.message})` : r.error.message}` };
  }
  // The reason is stderr's tail, or stdout's when a tool prints its error there (#162).
  const why = tail(r.stderr) || tail(r.stdout);
  if (r.status !== 0) return { version: null, error: `${what}: ${r.status === null ? `signal ${r.signal}` : `exit ${r.status}`}${why ? `: ${why}` : ''}` };
  const out = String(r.stdout ?? '').trim();
  const v = pattern ? out.match(pattern)?.[0] : out;
  return v ? { version: v } : { version: null, error: `${what}: no version in its output${out ? ` (${tail(out)})` : ''}` };
}
