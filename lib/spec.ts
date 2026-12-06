// The spec version every result records (SPEC §10). lib/spec-test.ts ties this constant to SPEC.md's
// title: a draft's results are never labelled with the draft's version, so this changes only when a
// version is declared.
export const SPEC_VERSION = 'SPEC v8.2';

// SPEC §12: results are compared only within one spec major. A minor step (editorial, or a new reported table) moves no
// number, so a table of this version accepts results recorded under an earlier minor of its major. A version that is not
// "SPEC vN" or "SPEC vN.M" (absent, malformed) matches nothing.
const major = (v: unknown) => (typeof v === 'string' ? /^SPEC v(\d+)(?:\.\d+)?$/.exec(v)?.[1] ?? null : null);
export const sameMajor = (a: unknown, b: unknown) => { const x = major(a); return x !== null && x === major(b); };
