// What an adapter's version() found out: the version, or the reason there is none (#138). version() keeps
// returning the bare string or null; versionInfo() is the same read with the reason, which repro.ts records.
export type VersionInfo = { version: string | null; error?: string };

// The first non-blank line (git's `fatal: ...` headline) and the last two, so a long message keeps both what failed and its hint.
const tail = (s: unknown) => {
  const lines = String(s ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  return [...new Set(lines.length > 3 ? [lines[0], ...lines.slice(-2)] : lines)].join(' | ').slice(0, 400);
};

/** The outcome of a spawnSync of `what` (a command line, for the message): the first match of `pattern` in stdout (all of it with none), else why not. */
export function versionOf(r: { status: number | null; signal?: string | null; error?: Error; stdout?: unknown; stderr?: unknown }, what: string, pattern: RegExp | null = null): VersionInfo {
  if (r.error) return { version: null, error: `${what}: ${r.error.message}` };
  if (r.status !== 0) return { version: null, error: `${what}: ${r.status === null ? `signal ${r.signal}` : `exit ${r.status}`}${tail(r.stderr) ? `: ${tail(r.stderr)}` : ''}` };
  const out = String(r.stdout ?? '').trim();
  const v = pattern ? out.match(pattern)?.[0] : out;
  return v ? { version: v } : { version: null, error: `${what}: no version in its output${out ? ` (${tail(out)})` : ''}` };
}
