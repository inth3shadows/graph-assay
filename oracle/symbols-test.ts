#!/usr/bin/env node
// Hermetic check of what counts as a document-local symbol (oracle/symbols.ts `isLocal`): a package whose name ends in
// "local" is not one, nor is a file or folder with `#local ` in its name. No `on('<rule>')` guards this, so `--mutate` cannot pin it; this file does.
import assert from 'node:assert/strict';
import { defName, isLocal, scipKind } from './symbols.ts';

const LOCAL = ['local 3', 'src/b.ts#local 3', 'a dir/b.ts#local 3', 'x#local shapes.ts#local 3', 'f.ts#local 243`<constructor>`().', 'f.py#local 3(kwargs)',
  // a path that holds backticks
  'src/a`b.ts#local 3', 'a`b`c.ts#local 3`<constructor>`().', 'x#local d/a`b.py#local 3(q)',
  // two backticked parts after the id
  'f.ts#local 3`<constructor>`().(`é`)'];
// symbol, its kind, its name
const GLOBAL: [string, string, string | null][] = [
  ['scip-typescript npm passport-local 1.0.0 src/`a.ts`/f().', 'method', 'f'],
  ['scip-typescript npm local 1.0.0 src/`a.ts`/Box#', 'type', 'Box'],
  ['scip-python python x-local 0 `pkg.mod`/Box#run().', 'method', 'run'],
  ['scip-go gomod example.com/x/local v1 `example.com/x/local`/F().', 'method', 'F'],
  ['scip-typescript npm p 1.0.0 src/`local utils.ts`/f().', 'method', 'f'],
  // a Python local version (PEP 440)
  ['scip-python python p 1.0+local main/f().', 'method', 'f'],
  ['scip-typescript npm p 1.0.0 src/`a.ts`/`x#local 1`.', 'term', 'x#local 1'],
  ['scip-typescript npm p 1.0.0 src/`x#local a.ts`/f().', 'method', 'f'],
  ['scip-typescript npm p 1.0.0 src/`x#local a.ts`/`g-h`#', 'type', 'g-h'],
  ['scip-typescript npm p 1.0.0 src/`x#local a``b.ts`/f().', 'method', 'f'],
];
for (const s of LOCAL) assert.deepEqual([isLocal(s), scipKind(s), defName(s)], [true, 'local', null], s);
for (const [s, kind, name] of GLOBAL) assert.deepEqual([isLocal(s), scipKind(s), defName(s)], [false, kind, name], s);
console.log(`ok    symbols: ${LOCAL.length} local and ${GLOBAL.length} global symbols read as such`);
