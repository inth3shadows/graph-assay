#!/usr/bin/env node
// Hermetic check that tools/setup-oracle-tools.sh reinstalls the npm tools when docker/package-lock.json or
// docker/package.json differs from the installed copy, not only when a scip version does (#172: an override moved
// glob without moving a pin, and a host kept the old tree). Stand-ins for npm, scip and scip-go; nothing is installed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const real = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cgqa-oracle-tools-')));
let n = 0;
const check = (name: string, fn: () => void) => { fn(); n++; console.log(`ok    ${name}`); };
try {
  const put = (f: string, t: string, mode = 0o644) => { const p = path.join(tmp, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t, { mode }); return p; };
  for (const f of ['tools/setup-oracle-tools.sh', 'tools/pins-args', 'pins.env', 'lib/config.ts', 'lib/main.ts', 'docker/package.json', 'docker/package-lock.json']) {
    put(`qa/${f}`, fs.readFileSync(path.join(real, f), 'utf8'), 0o755);
  }
  const pin = (k: string) => spawnSync(path.join(real, 'tools/pins-args'), ['--get', k], { encoding: 'utf8' }).stdout.trim();
  const tools = path.join(tmp, 'tools');
  const calls = path.join(tmp, 'npm-calls');
  // npm: logs each call (to $NPM_CALLS); exits 1 when $NPM_FAIL is set; the tree it would install is already in place
  put('bin/npm', '#!/bin/sh\necho "$*" >> "$NPM_CALLS"\n[ -z "$NPM_FAIL" ]\n', 0o755);
  // the installed state: both scip packages at their pins, the scip CLI and scip-go at theirs
  const installed = () => {
    fs.rmSync(tools, { recursive: true, force: true });
    for (const [p, k] of [['scip-typescript', 'SCIP_TYPESCRIPT_VERSION'], ['scip-python', 'SCIP_PYTHON_VERSION']]) {
      put(`tools/node_modules/@sourcegraph/${p}/package.json`, JSON.stringify({ version: pin(k) }));
    }
    put('tools/scip', `#!/bin/sh\necho ${pin('SCIP_VERSION')}\n`, 0o755);
    put('tools/scip-go', `#!/bin/sh\necho ${pin('SCIP_GO_VERSION')}\n`, 0o755);
    for (const f of ['package.json', 'package-lock.json']) {
      fs.copyFileSync(path.join(real, 'docker', f), path.join(tools, f));
      fs.copyFileSync(path.join(real, 'docker', f), path.join(tools, `.installed-${f}`));
    }
    fs.rmSync(calls, { force: true });
  };
  const setup = (fail = false) => {
    const r = spawnSync('bash', [path.join(tmp, 'qa/tools/setup-oracle-tools.sh')], { encoding: 'utf8',
      env: { PATH: `${path.join(tmp, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: tmp, ORACLE_TOOLS: tools, NODE_NO_WARNINGS: '1', NPM_CALLS: calls, ...(fail ? { NPM_FAIL: '1' } : {}) } });
    assert.equal(r.status, fail ? 1 : 0, r.stderr);
    return fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
  };

  check('same versions and the same lock: no reinstall', () => {
    installed();
    assert.equal(setup(), '');
  });
  check('same versions, a different lock: npm ci reinstalls from the repository lock', () => {
    installed();
    fs.writeFileSync(path.join(tools, '.installed-package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
    assert.match(setup(), /^ci --ignore-scripts/);
    assert.equal(fs.readFileSync(path.join(tools, 'package-lock.json'), 'utf8'), fs.readFileSync(path.join(real, 'docker/package-lock.json'), 'utf8'));
  });
  check('same versions, a different package.json (an override): npm ci reinstalls', () => {
    installed();
    fs.writeFileSync(path.join(tools, '.installed-package.json'), '{"name":"graph-assay-oracle-tools","private":true}\n');
    assert.match(setup(), /^ci --ignore-scripts/);
    assert.equal(fs.readFileSync(path.join(tools, 'package.json'), 'utf8'), fs.readFileSync(path.join(real, 'docker/package.json'), 'utf8'), 'the overrides are installed');
  });
  check('no stamp yet (a host set up before the stamps): npm ci reinstalls', () => {
    installed();
    fs.rmSync(path.join(tools, '.installed-package-lock.json'));
    assert.match(setup(), /^ci --ignore-scripts/);
  });
  check('a failed npm ci leaves no stamp: the next run reinstalls although the copied lock matches', () => {
    installed();
    fs.writeFileSync(path.join(tools, '.installed-package-lock.json'), '{}\n');
    assert.match(setup(true), /^ci --ignore-scripts/);
    fs.rmSync(calls);
    assert.match(setup(), /^ci --ignore-scripts/, 'retried');
    fs.rmSync(calls);
    assert.equal(setup(), '', 'then current');
  });
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log(`${n} oracle-tools setup checks`);
