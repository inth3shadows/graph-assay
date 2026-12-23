#!/usr/bin/env node
// Does oracle/py-signature.ts read a Python signature as Python's own parser does (SPEC §2, `py-signature-scope`)? A manual
// check over any body of code; tools/py-signature-check-test.ts runs it over a few odd signatures with recorded answers.
//
// Usage: node tools/py-signature-check.ts [--python <python3>] <file.py | dir> ...
//        node tools/py-signature-check.ts [--python <python3>] --record <file.py>
// Every `def` and `class` that Python parses must have each default, base and keyword value inside a span, and no
// annotation and no body. Exit 1 lists the differences. Files Python cannot parse are counted as skipped. --record writes
// the parser's answers for one file next to it, as <file>.json.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blankPython, inSpans, signatureSpans, type Span } from '../oracle/py-signature.ts';

type Place = [line: number, col: number];
export interface Definition { kind: 'def' | 'class'; name: string; at: Place; around: Span[]; annotations: Span[]; body: Place }

/** Where the scanner and Python's parser differ on one file; the counts say how much was compared. */
export function compare(file: string, source: string, definitions: Definition[]) {
  const text = source.replace(/^\ufeff/, ''); const raw = text.split('\n'); const lines = blankPython(text);
  const differences: string[] = []; let spansSeen = 0; let annotations = 0;
  const before = ([l, c]: Place): Place => (c ? [l, c - 1] : [l, c]);
  for (const { kind, name, at: [line, col], around, annotations: notes, body } of definitions) {
    const where = `${file}:${line} ${kind} ${name}`;
    // from `def`, `async def` or `class` to the end of the name, over a line continuation
    const lead = /^(?:async[\s\\]+)?(?:def|class)[\s\\]+/.exec(raw.slice(line - 1, line + 3).join('\n').slice(col));
    if (!lead) { differences.push(`${where}: no statement at its place`); continue; }
    const head = lead[0].split('\n'); const nameLine = line + head.length - 1;
    const nameEnd = (head.length === 1 ? col : 0) + head.at(-1)!.length + name.length;
    const spans = signatureSpans((l) => lines[l - 1] ?? '', lines.length, nameLine, nameEnd, kind === 'class');
    if (!spans) { differences.push(`${where}: unread`); continue; }
    spansSeen += around.length; annotations += notes.length;
    for (const [from, to] of around) if (!spans.some((s) => inSpans([s], from) && inSpans([s], before(to)))) differences.push(`${where}: the value at ${from.join(':')} is in no span`);
    for (const [from, to] of notes) if (inSpans(spans, from) || inSpans(spans, before(to))) differences.push(`${where}: the annotation at ${from.join(':')} is in a span`);
    if (inSpans(spans, body)) differences.push(`${where}: the body is in a span`);
    if (kind === 'def' && spans.length !== around.length) differences.push(`${where}: ${spans.length} spans for ${around.length} defaults`);
  }
  return { differences, values: spansSeen, annotations };
}

const helper = path.join(path.dirname(fileURLToPath(import.meta.url)), 'py-signature-check.py');
function parse(python: string, files: string[]): { python: string; skipped: number; files: [string, Definition[]][] } {
  const r = spawnSync(python, ['-I', helper, 'spans'], { input: files.join('\n'), encoding: 'utf8', maxBuffer: 2 ** 30 });
  if (r.status !== 0) throw new Error(`${python}: ${(r.stderr || r.error?.message || '').trim().split('\n').at(-1)}`);
  return JSON.parse(r.stdout);
}

function pythonFiles(p: string): string[] {
  if (!fs.statSync(p).isDirectory()) return [p];
  return fs.readdirSync(p, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? pythonFiles(path.join(p, e.name)) : e.isFile() && e.name.endsWith('.py') ? [path.join(p, e.name)] : []));
}

function main(args: string[]) {
  const usage = 'usage: node tools/py-signature-check.ts [--python <python3>] <file.py | dir> ... | --record <file.py>';
  let python = 'python3'; let record = false; const paths: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--python' && args[i + 1]) python = args[++i];
    else if (args[i] === '--record') record = true;
    else if (args[i].startsWith('--')) throw new Error(usage);
    else paths.push(path.resolve(args[i]));
  }
  if (!paths.length || (record && paths.length > 1)) throw new Error(usage);
  const files = paths.flatMap(pythonFiles);
  const parsed = parse(python, files);
  if (record) {
    if (!parsed.files.length) throw new Error(`Python ${parsed.python} cannot parse ${paths[0]}`);
    const out = paths[0].replace(/\.py$/, '.json');
    fs.writeFileSync(out, `{"python": "${parsed.python}", "definitions": [\n${parsed.files[0][1].map((d) => JSON.stringify(d)).join(',\n')}\n]}\n`);
    console.log(`${out}: ${parsed.files[0][1].length} definitions, Python ${parsed.python}`); return;
  }
  const total = { definitions: 0, values: 0, annotations: 0 }; const differences: string[] = [];
  for (const [file, definitions] of parsed.files) {
    const r = compare(file, fs.readFileSync(file, 'utf8'), definitions);
    total.definitions += definitions.length; total.values += r.values; total.annotations += r.annotations; differences.push(...r.differences);
  }
  for (const d of differences.slice(0, 50)) console.log(d);
  console.log(`Python ${parsed.python}: ${parsed.files.length} files (${parsed.skipped} skipped), ${total.definitions} definitions, ${total.values} defaults, bases and keywords, ${total.annotations} annotations, ${differences.length} differences`);
  // nothing compared is no agreement
  if (differences.length || !total.definitions) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`py-signature-check: ${(e as Error).message}`); process.exitCode = 2; }
}
