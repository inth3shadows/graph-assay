// Run one SCIP indexer under lib/sandbox.ts's isolation (#8, SECURITY.md): the same backends as the
// subjects (unshare, else the no-network docker container, else none with a warning), an allowlisted
// environment, and, under docker, only the mounts given here. For oracle/run.sh and scip-python.sh.
//
//   node oracle/sandboxed.ts [--ro P]... [--rw P]... [--env K=V]... [--memory 8g] [--nice] -- /abs/exe args...
//
// The child sees PATH, locale and TZ from the caller, and each --env on top. stdout and stderr pass
// through; the exit status is the indexer's (1 when it was killed or could not start). The isolation
// used goes to stderr first, so the indexer's log records it.
import * as path from 'node:path';
import { isMain } from '../lib/main.ts';
import * as sandbox from '../lib/sandbox.ts';

const PASS_ENV = /^(PATH|LANG|LC_[A-Z]+|TZ)$/;

export function parse(args: string[]) {
  const o = { ro: [] as string[], rw: [] as string[], env: {} as Record<string, string>, memory: undefined as string | undefined, nice: false, argv: [] as string[] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => { const v = args[++i]; if (v === undefined) throw new Error(`${a} needs a value`); return v; };
    if (a === '--') { o.argv = args.slice(i + 1); break; }
    else if (a === '--ro') o.ro.push(path.resolve(val()));
    else if (a === '--rw') o.rw.push(path.resolve(val()));
    else if (a === '--env') { const v = val(); const eq = v.indexOf('='); if (eq < 1) throw new Error(`--env takes K=V; got ${v}`); o.env[v.slice(0, eq)] = v.slice(eq + 1); }
    else if (a === '--memory') o.memory = val();
    else if (a === '--nice') o.nice = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.argv.length || !path.isAbsolute(o.argv[0])) throw new Error('give the indexer after `--`, its executable as an absolute path');
  return o;
}

if (isMain(import.meta.url)) {
  let o: ReturnType<typeof parse>;
  try { o = parse(process.argv.slice(2)); } catch (e) { console.error(`sandboxed.ts: ${(e as Error).message}`); process.exit(2); }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => PASS_ENV.test(k) && v !== undefined)) as Record<string, string>, ...o.env };
  console.error(`[graph-assay] indexer isolation: ${sandbox.backend()}`);
  const r = sandbox.run(o.argv, { cwd: process.cwd(), env, timeoutMs: 0, nice: o.nice, maxBuffer: 1 << 30, rw: o.rw, ro: o.ro, memory: o.memory });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  if (r.error) console.error(`sandboxed.ts: ${r.error.message}`);
  process.exit(r.status ?? 1);
}
