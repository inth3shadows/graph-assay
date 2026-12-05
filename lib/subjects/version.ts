// What an adapter's version() found out: the version, or the reason there is none (#138). version() keeps
// returning the bare string or null; versionInfo() is the same read with the reason, which repro.ts records.
export type VersionInfo = { version: string | null; error?: string };

const tail = (s: unknown) => String(s ?? '').trim().split('\n').slice(-3).join(' | ').slice(0, 400);

/** The outcome of a spawnSync of `what` (a command line, for the message): the first match of `pattern` in stdout (all of it with none), else why not. */
export function versionOf(r: { status: number | null; signal?: string | null; error?: Error; stdout?: unknown; stderr?: unknown }, what: string, pattern: RegExp | null = null): VersionInfo {
  if (r.error) return { version: null, error: `${what}: ${r.error.message}` };
  if (r.status !== 0) return { version: null, error: `${what}: ${r.status === null ? `signal ${r.signal}` : `exit ${r.status}`}${tail(r.stderr) ? `: ${tail(r.stderr)}` : ''}` };
  const out = String(r.stdout ?? '').trim();
  const v = pattern ? out.match(pattern)?.[0] : out;
  return v ? { version: v } : { version: null, error: `${what}: no version in its output${out ? ` (${tail(out)})` : ''}` };
}
