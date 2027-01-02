// Drive the real sync adapter/child boundary with a test Docker client and no Docker daemon.
import * as assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { crashDelay, disturbUpdate } from './sync-disturb.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-disturb-test-'));
const originalPath = process.env.PATH;
const originalKernel = process.env.CODEGRAPH_KERNEL;
const originalNodeOptions = process.env.NODE_OPTIONS;
try {
  const bin = path.join(tmp, 'test bin');
  const states = path.join(tmp, 'states');
  const work = path.join(tmp, 'work');
  const home = path.join(tmp, 'home');
  const build = path.join(tmp, 'test build.js');
  for (const dir of [bin, states, work, home]) fs.mkdirSync(dir);
  fs.writeFileSync(build, 'throw new Error("the build must only run inside Docker");\n');
  const testMode = path.join(tmp, 'mode');
  const killed = path.join(tmp, 'killed');
  const cleanupCalls = path.join(tmp, 'cleanup');
  const forwarded = path.join(tmp, 'forwarded');
  const readers = path.join(tmp, 'readers');
  const fake = String.raw`
    const fs = require('node:fs');
    const path = require('node:path');
    const { createHash } = require('node:crypto');
    const { spawnSync } = require('node:child_process');
    const [cmd, ...args] = process.argv.slice(2);
    const mode = fs.readFileSync(testMode, 'utf8');
    const live = () => fs.readdirSync(states).filter((id) => !id.endsWith('.killed'));
    const name = () => args[args.indexOf('--name') + 1];
    if (cmd === 'run') {
      // The process in which an adapter reads its tool's store, a docker run that the supervisor must not take for the tool's: run it here.
      if (mode === 'store' && !args.includes('--cidfile')) {
        fs.appendFileSync(readers, name() + '\n');
        const argv = args.slice(args.indexOf('graph-assay-sandbox:1') + 1);
        process.exit(spawnSync(argv[0], argv.slice(1), { stdio: 'inherit', cwd: args[args.indexOf('--workdir') + 1] }).status ?? 1);
      }
      if (mode === 'mark') fs.appendFileSync(forwarded, fs.readFileSync(0, 'utf8'));
      if (mode === 'preload') fs.writeFileSync(forwarded, process.env.FAKE_DOCKER_TOOL_NODE_OPTIONS);
      const id = createHash('sha256').update(name()).digest('hex');
      const file = path.join(states, id);
      fs.writeFileSync(file, name());
      const cidfile = args[args.indexOf('--cidfile') + 1];
      fs.writeFileSync(cidfile, id);
      const first = cidfile.endsWith('container-0');
      const supervisor = process.ppid;
      if (mode === 'orphaned') { console.error('lost Docker client'); process.exit(125); }
      const deadline = Date.now() + (mode === 'abrupt' ? 5000 : mode === 'kill-race' ? 400 : 1000);
      const wait = setInterval(() => {
        if (mode === 'abrupt' && !first && process.ppid === supervisor
          && fs.existsSync(path.join(path.dirname(cidfile), 'container-0'))) {
          process.kill(supervisor, 'SIGKILL');
        }
        const hit = fs.existsSync(file + '.killed');
        if (!hit && Date.now() < deadline) return;
        clearInterval(wait);
        fs.rmSync(file);
        if (hit) { fs.rmSync(file + '.killed'); process.exitCode = 137; }
        else if (mode === 'primary-failed' && first) { console.error('database busy'); process.exitCode = 1; }
        else {
          if (mode === 'store' && first) {
            const { DatabaseSync } = require('node:sqlite');
            fs.mkdirSync(process.env.CRG_DATA_DIR, { recursive: true });
            const db = new DatabaseSync(path.join(process.env.CRG_DATA_DIR, 'graph.db'));
            db.exec('CREATE TABLE IF NOT EXISTS nodes (kind, name, qualified_name, file_path, line_start, line_end, language); CREATE TABLE IF NOT EXISTS edges (id, kind, source_qualified, target_qualified, file_path, line, extra, confidence_tier);');
            db.close();
          }
          if (mode === 'kernel' && first) console.log('[codegraph-kernel] loaded test');
          console.log('Synced 1 changed files');
        }
      }, 10);
    } else if (cmd === 'ps') {
      if (mode === 'bad-ps') { console.error('daemon refuses ps'); process.exit(1); }
      if (mode !== 'hidden') for (const id of live()) {
        try { console.log(id, fs.readFileSync(path.join(states, id), 'utf8')); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      console.log('a'.repeat(64), 'graph-assay-123-other');
    } else if (cmd === 'kill') {
      const [flag, signal, id] = args;
      const file = path.join(states, id);
      if (flag !== '-s' || signal !== 'KILL' || !fs.existsSync(file)) { process.exit(3); }
      fs.appendFileSync(killed, fs.readFileSync(file, 'utf8') + '\n');
      if (mode === 'kill-race') { console.error('container already stopped'); process.exit(1); }
      fs.writeFileSync(file + '.killed', '');
    } else if (cmd === 'rm' && (mode === 'orphaned' || mode === 'abrupt')) {
      const id = args.at(-1);
      fs.appendFileSync(cleanupCalls, id + '\n');
      if (mode === 'orphaned') { console.error('daemon unavailable'); process.exit(1); }
      if (!fs.existsSync(path.join(states, id))) { console.error('unexpected container'); process.exit(1); }
      fs.writeFileSync(path.join(states, id + '.killed'), '');
    } else { console.error('unexpected docker command', cmd); process.exit(2); }
  `;
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh
export FAKE_DOCKER_TOOL_NODE_OPTIONS="$NODE_OPTIONS"
unset NODE_OPTIONS
exec "${process.execPath}" "${path.join(bin, 'docker.cjs')}" "$@"
`, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'docker.cjs'),
    `const { states, testMode, killed, cleanupCalls, forwarded, readers } = ${JSON.stringify({ states, testMode, killed, cleanupCalls, forwarded, readers })};\n${fake}`);
  delete process.env.NODE_OPTIONS;
  process.env.PATH = `${bin}:${originalPath}`;
  process.env.CODEGRAPH_KERNEL = '0';
  const disturbance = (mode: 'crash' | 'concurrent', fakeMode: string, afterMs = 0, subject = 'codegraph') => {
    fs.writeFileSync(testMode, fakeMode);
    return disturbUpdate({ mode, subject, work, afterMs }, build, home);
  };
  const hit = disturbance('crash', 'normal');
  assert.equal(hit.run.status, 137);
  assert.deepEqual(hit.observation, { landed: true, overlap: false });
  assert.match(fs.readFileSync(killed, 'utf8'), /^graph-assay-\d+-[a-f0-9]{8}\n$/);

  for (const [fakeMode, delay] of [['normal', 5000], ['kill-race', 0]] as const) {
    const missed = disturbance('crash', fakeMode, delay);
    assert.equal(missed.run.ok, true);
    assert.deepEqual(missed.observation, { landed: false, overlap: false });
  }
  const overlaps = disturbance('concurrent', 'normal').observation;
  assert.equal(overlaps.overlap, true);
  assert.equal(overlaps.pair?.[1].ok, true);
  assert.match(overlaps.pair?.[1].stdout ?? '', /Synced 1 changed files/);
  assert.equal(disturbance('concurrent', 'hidden').observation.overlap, false);
  assert.deepEqual(disturbance('crash', 'bad-ps').observation,
    { landed: false, overlap: false, error: 'docker ps: daemon refuses ps' });

  const partial = disturbance('concurrent', 'primary-failed');
  assert.equal(partial.run.ok, true);
  assert.deepEqual(partial.observation.pair?.map((r) => r.status), [1, 0]);

  const abrupt = disturbance('concurrent', 'abrupt');
  assert.equal(abrupt.observation.unsafe, true);
  assert.match(abrupt.observation.error ?? '', /Docker supervisor returned before sandbox shutdown was confirmed/);
  const removed = fs.readFileSync(cleanupCalls, 'utf8').trim().split('\n');
  assert.equal(new Set(removed).size, 2, 'the outer driver removes both of the supervisor’s recorded IDs');
  assert.ok(removed.every((id) => /^[a-f0-9]{64}$/.test(id)), 'cleanup uses container IDs');
  fs.unlinkSync(cleanupCalls);

  const orphaned = disturbance('concurrent', 'orphaned');
  assert.equal(orphaned.observation.unsafe, true);
  assert.match(orphaned.observation.error ?? '', /could not stop .*daemon unavailable/);
  assert.equal(new Set(fs.readFileSync(cleanupCalls, 'utf8').trim().split('\n')).size, 2);

  for (const kernel of ['1', '']) {
    process.env.CODEGRAPH_KERNEL = kernel;
    const mixed = disturbance('concurrent', 'kernel');
    assert.equal(mixed.run.ok, true);
    assert.deepEqual(mixed.observation.pair?.map((r) => r.ok), [true, false]);
    assert.match(mixed.observation.pair?.[1].output ?? '', /did not load the requested kernel/);
  }

  // An adapter that reads its tool's store in a second docker run (#264): that run is neither killed, nor doubled, nor observed.
  const reads = () => { const f = fs.existsSync(readers) ? fs.readFileSync(readers, 'utf8').trim().split('\n').length : 0; fs.rmSync(readers, { force: true }); return f; };
  const store = (mode: 'crash' | 'concurrent', afterMs = 0) => disturbance(mode, 'store', afterMs, 'code-review-graph');
  const struck = store('crash');
  assert.equal(struck.run.status, 137); assert.deepEqual(struck.observation, { landed: true, overlap: false }); assert.equal(reads(), 0, 'whether a store can be read is asked once, by the run and not at each step');
  const late = store('crash', 5000);
  assert.equal(late.run.ok, true, late.run.output); assert.deepEqual(late.observation, { landed: false, overlap: false }); assert.equal(reads(), 1);
  const both = store('concurrent');
  assert.equal(both.run.ok, true, both.run.output); assert.equal(both.observation.overlap, true); assert.equal(both.observation.pair?.length, 2); assert.equal(reads(), 1);

  // The Docker child receives the tool's environment. It must not load graph-assay's config from it.
  const control = path.join(tmp, 'control');
  const configHome = path.join(tmp, 'tool-config');
  fs.mkdirSync(control);
  fs.mkdirSync(path.join(configHome, 'graph-assay'), { recursive: true });
  fs.writeFileSync(path.join(configHome, 'graph-assay', 'config.json'), '{invalid');
  fs.writeFileSync(path.join(control, 'request.json'), '{}');
  const probe = spawnSync(process.execPath, [path.join(import.meta.dirname, 'sync-disturb.ts'), 'docker', control, 'invalid'], {
    encoding: 'utf8', env: { ...process.env, XDG_CONFIG_HOME: configHome },
  });
  assert.equal(probe.status, 1);
  assert.equal(probe.stderr.trim(), 'unexpected Docker sandbox invocation');

  // The mark that lib/sandbox.ts gives a tool's starter on standard input reaches both containers (#415).
  fs.writeFileSync(testMode, 'mark'); fs.writeFileSync(path.join(control, 'request.json'), '{"mode":"concurrent","subject":"codegraph"}');
  const marked = spawnSync(process.execPath, [path.join(import.meta.dirname, 'sync-disturb.ts'), 'docker', control, 'run', '-i', '--name', `graph-assay-${process.pid}-0123abcd`, '--label', 'graph-assay.sandbox=1'], { encoding: 'utf8', input: 'a mark\n' });
  assert.equal(marked.status, 0, marked.stderr); assert.equal(fs.readFileSync(forwarded, 'utf8'), 'a mark\na mark\n'); fs.rmSync(forwarded);

  // A relative preload resolves inside the tool's tree only. The host children must never load it.
  const loaded = path.join(tmp, 'preload-executed-on-host');
  fs.writeFileSync(path.join(work, 'test-preload.cjs'), `require('node:fs').writeFileSync(${JSON.stringify(loaded)}, 'loaded');\n`);
  process.env.NODE_OPTIONS = '--require=./test-preload.cjs';
  assert.equal(disturbance('crash', 'preload').observation.landed, true);
  assert.equal(fs.existsSync(loaded), false);
  assert.equal(fs.readFileSync(forwarded, 'utf8'), process.env.NODE_OPTIONS);
  delete process.env.NODE_OPTIONS;

  const first = crashDelay('seed', 1, 20_000);
  assert.equal(crashDelay('seed', 1, 20_000), first);
  assert.ok(first >= 2000 && first <= 18_000);
  assert.notEqual(crashDelay('seed', 2, 20_000), first);
  for (const script of ['sync.ts', 'sync-history.ts']) {
    const r = spawnSync(process.execPath, [path.join(import.meta.dirname, script), '--disturb', 'typo'], { encoding: 'utf8' });
    assert.equal(r.status, 2, script);
    assert.match(r.stderr, /--disturb expects crash or concurrent/);
  }
  console.log('sync-disturb: crash, overlap, missed disturbance and Docker error checks passed');
} finally {
  if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  if (originalNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = originalNodeOptions;
  if (originalKernel === undefined) delete process.env.CODEGRAPH_KERNEL; else process.env.CODEGRAPH_KERNEL = originalKernel;
  fs.rmSync(tmp, { recursive: true, force: true });
}
