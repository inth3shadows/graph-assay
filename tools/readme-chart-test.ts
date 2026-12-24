#!/usr/bin/env node
// The README's chart is drawn from its table, and the committed files are up to date (tools/readme-chart.ts).
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEAD, draw, file, main, readScope, readTable } from './readme-chart.ts';

const qa = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
let n = 0; const check = (name: string, f: () => void) => { f(); n++; console.log(`ok    ${name}`); };
const INTRO = 'Averages over two held-out repositories (one Python,\none Go), in percent, with 95% intervals. Corpus v9, SPEC v1.2, from';
const table = (...rows: string[]) => ['# x', INTRO, '', `| Tool, measured version | ${HEAD.join(' | ')} |`, '|---|---|---|---|---|', ...rows, '', 'text'].join('\n');
const A = '| [b-tool](https://example.com/b) 1.2 | 90.0 [80.0–95.5] | 50.0 [0.0–100.0] | 10.0 [9.0–11.0] | 20.0 [19.0–21.0] |';
const B = '| a<b 2 | n/a | n/a | 30.0 [29.0–31.0] | 40.0 [39.0–41.0] |';

check('the committed charts are the ones the README gives', () => assert.equal(main(qa, true), 0));
check('rows keep the table\'s order, a link gives its text, and n/a is no value', () => {
  const rows = readTable(table(A, B));
  assert.deepEqual(rows.map((r) => r.tool), ['b-tool 1.2', 'a<b 2']);
  assert.deepEqual(rows[0].cells[0], { value: '90.0', low: 80, high: 95.5 }); assert.equal(rows[1].cells[0], null);
});
check('what the chart cannot read is an error, never a gap', () => {
  assert.throws(() => readTable('no table'), /no results table/); assert.throws(() => readTable(table()), /empty/);
  assert.throws(() => readTable(table(A.replace('90.0 [', '90 ['))), /not a value/); assert.throws(() => readTable(table(A.replace('90.0 [', '99.0 ['))), /outside its interval/);
  assert.throws(() => readTable(table('| x | n/a |')), /row of 1/);
  assert.throws(() => readTable(table(A, B.replace('30.0 [29.0–31.0]', 'n/a'))), /n\/a on pairs/); // the chart gives a reason that holds for call sites only
  assert.throws(() => readTable(table(A, B.slice(2))), /not a table row/); // GitHub shows this row too
  assert.throws(() => readScope(table(A).replace('in percent', '')), /which repositories/);
});
check('a table with a gap is an error, though each of its rows reads', () => {
  assert.throws(() => readTable(table(A, '', B)), /blank line inside/); assert.throws(() => readTable(table(A, '', ` ${B}`)), /blank line inside/);
  assert.throws(() => readTable(table(A, '', B, '---')), /blank line inside/); // a rule under a lost row is no separator
  // a second table is no gap, in any form GitHub reads as one
  for (const [head, under] of [['| L | T |', '|---|:-:|'], [' | L | T |', ' |---|---|'], ['| L | T |', '   | --- | --- |'], ['| L | T', '|---|---'], ['| L | T |', '---|---'], ['| L |', '|---|']]) {
    assert.equal(readTable(table(A, B, '', head, under, '| Go | x |')).length, 2, `${head} over ${under}`);
  }
  assert.throws(() => readTable(table(A, B).replace('|---|---|---|---|---|\n', '')), /no separator line/);
  for (const sep of ['|---|', '|---|---|---|---|---|---|', '| a | b | c | d | e |']) assert.throws(() => readTable(table(A, B).replace('|---|---|---|---|---|', sep)), /no separator line/, sep); // GitHub shows no table
  for (const sep of ['---|---|---|---|---', ' | :-- | --: | :-: | - | --- | ']) assert.equal(readTable(table(A, B).replace('|---|---|---|---|---|', sep)).length, 2, sep);
  assert.throws(() => readTable(table(A, B.replace('n/a', '30.0 [29.0–31.0]'))), /n\/a in one call-site column/);
});
check('the note comes from the sentence above the table and is plain text that fits', () => {
  const scope = 'Two held-out repositories (one Python, one Go). Corpus v9, SPEC v1.2.';
  const other = 'Averages over three old repositories, in percent, with 95% intervals. Corpus v3, SPEC v8.0, from';
  assert.equal(readScope(table(A)), scope);
  assert.equal(readScope(`${other}\n\n${table(A)}\n\n${other}\n`), scope); // the same words before the section and after the table
  assert.equal(readScope(table(A).replace('# x\n', '# x\nAverages over repositories are unweighted.\n\n')), scope);
  assert.throws(() => readScope(`${table(A).replace('in percent', '')}\n\n${other}\n`), /which repositories/);
  assert.throws(() => readScope(table(A).replace('# x\n', '# x\nOnce: ')), /which repositories/); // it opens its paragraph
  for (const c of '*_`<>[]&\\') assert.throws(() => readScope(table(A).replace('two held-out', `two ${c}held-out`)), /markup/, c);
  const long = (n: number) => table(A).replace('two held-out', `two ${'x'.repeat(n - scope.length - 1)} held-out`);
  assert.equal(readScope(long(90)).length, 90); assert.throws(() => readScope(long(91)), /too long/);
});
check('every value is drawn at its place, and both themes differ in colour only', () => {
  const svg = draw(readTable(table(A, B)), 'light', readScope(table(A))); const dark = draw(readTable(table(A, B)), 'dark', readScope(table(A)));
  // 0 to 100 spans 250 units from x=222: the band from 80 to 95.5, the tick centred on 90
  assert.match(svg, /<rect x="422" y="\d+" width="38.8"/); assert.match(svg, /<rect x="445.5" y="\d+" width="3"/);
  for (const v of ['90.0', '50.0', '10.0', '20.0', '30.0', '40.0']) assert.equal(svg.split(`>${v}</text>`).length, 2, v);
  assert.equal(svg.split('n/a: it records no call lines').length, 3); assert.match(svg, />Not a ranking\. Two held-out repositories \(one Python, one Go\)\. Corpus v9, SPEC v1\.2\.</); assert.match(svg, />a&lt;b 2</);
  const plain = (s: string) => s.replace(/#[0-9a-f]{6}/g, '#'); assert.notEqual(svg, dark); assert.equal(plain(svg), plain(dark));
});
check('--check finds a chart that is stale or missing, and writes nothing', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-chart-')); const err = console.error; const log = console.log; console.error = console.log = () => {};
  try {
    fs.writeFileSync(path.join(d, 'README.md'), table(A)); assert.equal(main(d, true), 1); assert.equal(fs.existsSync(path.join(d, 'assets')), false);
    assert.equal(main(d, false), 0); assert.equal(main(d, true), 0);
    fs.writeFileSync(path.join(d, 'README.md'), table(A.replace('90.0 [', '90.1 ['))); const before = fs.readFileSync(path.join(d, file('dark')), 'utf8');
    assert.equal(main(d, true), 1); assert.equal(fs.readFileSync(path.join(d, file('dark')), 'utf8'), before);
  } finally { console.error = err; console.log = log; fs.rmSync(d, { recursive: true, force: true }); }
});
console.log(`${n}/${n} README chart checks`);
