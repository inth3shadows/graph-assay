#!/usr/bin/env node
// Draws the README's first results table as a chart, in a light and a dark version: node tools/readme-chart.ts [--check]
//
// README.md is the only source: the values come from the table, and the note on what they cover from the sentence above
// it. `--check` writes nothing and exits 1 when a committed chart is not the one the README gives
// (tools/readme-chart-test.ts runs it in CI).
// Tools stay in the table's order and share one colour: the chart ranks nothing.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/main.ts';

export interface Cell { value: string; low: number; high: number }
export interface Row { tool: string; cells: (Cell | null)[] }
/** The longest scope that fits on the note's line. */
const SCOPE_MAX = 90;
export const HEAD = ['Call-site precision', 'Call-site recall', 'Pair precision', 'Pair recall'];

/** The README's lines, and the one that holds the header `| Tool, measured version | <HEAD> |`. */
function findTable(readme: string): { lines: string[]; at: number } {
  const lines = readme.split('\n');
  const at = lines.indexOf(`| Tool, measured version | ${HEAD.join(' | ')} |`);
  if (at < 0) throw new Error('README.md has no results table with the header this chart reads');
  return { lines, at };
}

/** The number of columns of a table's separator line as GitHub reads it (indented or not, outer pipes optional); 0 for any
 *  other line. */
function separatorColumns(line = ''): number {
  const cells = line.trim().replace(/^\||\|$/g, '').split('|');
  return line.includes('|') && cells.every((c) => /^\s*:?-+:?\s*$/.test(c)) ? cells.length : 0;
}

/** The rows of the results table. */
export function readTable(readme: string): Row[] {
  const { lines, at } = findTable(readme);
  if (separatorColumns(lines[at + 1]) !== HEAD.length + 1) throw new Error(`the results table has no separator line of ${HEAD.length + 1} columns under its header`);
  const rows: Row[] = [];
  for (const [i, line] of lines.entries()) {
    if (i < at + 2) continue;
    if (!line.trim()) {
      const [next, under] = lines.slice(i).filter((l) => l.trim());
      if (next?.trim().startsWith('|') && !separatorColumns(under)) throw new Error('a blank line inside the results table: the rows after it would be left out');
      break;
    }
    if (!line.startsWith('|')) throw new Error(`not a table row, and no blank line ends the results table: ${line}`);
    const [tool, ...cells] = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length !== HEAD.length) throw new Error(`the results table has a row of ${cells.length} values: ${line}`);
    if ((cells[0] === 'n/a') !== (cells[1] === 'n/a')) throw new Error(`n/a in one call-site column only, where the chart's reason would be false: ${line}`);
    rows.push({ tool: tool.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'), cells: cells.map((c, i) => {
      if (c === 'n/a' && i > 1) throw new Error(`n/a on pairs, where the chart has no reason to give: ${line}`);
      if (c === 'n/a') return null;
      const m = /^(\d+\.\d) \[(\d+\.\d)–(\d+\.\d)\]$/.exec(c);
      if (!m) throw new Error(`not a value with its interval, nor n/a: ${c}`);
      const cell = { value: m[1], low: Number(m[2]), high: Number(m[3]) };
      if (!(cell.low <= Number(m[1]) && Number(m[1]) <= cell.high && cell.high <= 100)) throw new Error(`a value outside its interval: ${c}`);
      return cell;
    }) });
  }
  if (!rows.length) throw new Error('the results table is empty');
  return rows;
}

/** What the averages cover, from the sentence that opens a paragraph between the table and the heading above it, so that
 *  the picture says it when it is shared alone. */
export function readScope(readme: string): string {
  const { lines, at } = findTable(readme); const above = lines.slice(0, at);
  const section = above.slice(above.findLastIndex((l) => /^#+ /.test(l)) + 1).join('\n');
  const m = section.split(/\n\s*\n/).map((p) => /^Averages over (.+?), in percent, with 95% intervals\. (Corpus v\d+, SPEC v\d+\.\d+), from/.exec(p.trim().replace(/\s+/g, ' '))).find((x) => x);
  if (!m) throw new Error('README.md does not say which repositories, corpus and SPEC the results cover in the form this chart reads');
  if (/[*_`<>[\]&\\]/.test(m[1])) throw new Error(`the sentence above the results table has markup, which the chart would draw as it is: ${m[1]}`);
  const scope = `${m[1][0].toUpperCase()}${m[1].slice(1)}. ${m[2]}.`;
  if (scope.length > SCOPE_MAX) throw new Error(`the sentence above the results table is too long for the chart: ${scope.length} characters, at most ${SCOPE_MAX}`);
  return scope;
}

const THEMES = {
  light: { surface: '#ffffff', ink: '#1f2328', quiet: '#59636e', grid: '#d1d9e0', mark: '#257de0' },
  dark: { surface: '#0d1117', ink: '#f0f6fc', quiet: '#9198a1', grid: '#3d444d', mark: '#338ced' },
};
export type Theme = keyof typeof THEMES;
export const file = (theme: Theme) => `assets/results-${theme}.svg`;

const W = 880, LABEL = 222, PLOT = 250, VALUE = 48, GAP = 24, ROW = 28;
const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function draw(rows: Row[], theme: Theme, scope: string): string {
  const c = THEMES[theme]; const out: string[] = [];
  const text = (x: number, y: number, s: string, how = '') => out.push(`<text x="${x}" y="${y}" ${how || `fill="${c.ink}"`}>${xml(s)}</text>`);
  const block = 58 + rows.length * ROW + 34;
  const H = 2 * block + 36;
  [0, 1].forEach((track) => {
    const top = track * block;
    text(0, top + 20, ['Call sites', 'Pairs'][track], `fill="${c.ink}" font-weight="600" font-size="15"`);
    text(0, top + 38, ['one call at one line', 'one caller and one callee'][track], `fill="${c.quiet}" font-size="12"`);
    const first = top + 58; const last = first + rows.length * ROW;
    rows.forEach((r, i) => text(0, first + i * ROW + 19, r.tool));
    [0, 1].forEach((measure) => {
      const left = LABEL + measure * (PLOT + VALUE + GAP); const x = (v: number) => +(left + v / 100 * PLOT).toFixed(1);
      text(left, top + 38, ['Precision', 'Recall'][measure], `fill="${c.ink}" font-weight="600"`);
      for (const t of [0, 25, 50, 75, 100]) {
        out.push(`<line x1="${x(t)}" y1="${first}" x2="${x(t)}" y2="${last}" stroke="${c.grid}"/>`);
        text(x(t), last + 17, t === 100 ? '100%' : String(t), `fill="${c.quiet}" font-size="12" text-anchor="middle"`);
      }
      rows.forEach((r, i) => {
        const cell = r.cells[track * 2 + measure]; const y = first + i * ROW + 14;
        if (!cell) { text(x(0) + 8, y + 5, 'n/a: it records no call lines', `fill="${c.quiet}" font-size="12" stroke="${c.surface}" stroke-width="6" paint-order="stroke"`); return; }
        // a band and a tick: a dot would hide the narrow intervals
        out.push(`<rect x="${x(cell.low)}" y="${y - 5}" width="${+(x(cell.high) - x(cell.low)).toFixed(1)}" height="10" rx="2" fill="${c.mark}" fill-opacity="0.4"/>`,
          `<rect x="${+(x(Number(cell.value)) - 1.5).toFixed(1)}" y="${y - 9}" width="3" height="18" rx="1" fill="${c.mark}"/>`);
        text(left + PLOT + VALUE, y + 5, cell.value, `fill="${c.ink}" text-anchor="end"`);
      });
    });
  });
  text(LABEL, H - 24, 'Tick: average, in percent. Band: 95% interval. Tools in alphabetical order.', `fill="${c.quiet}" font-size="12"`);
  text(LABEL, H - 6, `Not a ranking. ${scope}`, `fill="${c.quiet}" font-size="12"`);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" font-size="14" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif">
<title>Precision and recall of ${rows.length} tools, with 95% intervals</title>
${out.join('\n')}
</svg>
`;
}

export function main(root: string, check: boolean): number {
  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8'); const rows = readTable(readme); const scope = readScope(readme); let stale = 0;
  for (const theme of Object.keys(THEMES) as Theme[]) {
    const p = path.join(root, file(theme)); const want = draw(rows, theme, scope);
    if (!check) { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, want); console.log(`wrote ${file(theme)}`); continue; }
    if (fs.existsSync(p) && fs.readFileSync(p, 'utf8') === want) continue;
    stale++; console.error(`${file(theme)} is not the chart of README.md's table: run node tools/readme-chart.ts`);
  }
  return stale ? 1 : 0;
}

if (isMain(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.some((a) => a !== '--check')) { console.error('usage: readme-chart.ts [--check]'); process.exit(2); }
  try { process.exitCode = main(path.dirname(path.dirname(fileURLToPath(import.meta.url))), args.includes('--check')); }
  catch (e) { console.error(`readme-chart: ${(e as Error).message}`); process.exitCode = 1; }
}
