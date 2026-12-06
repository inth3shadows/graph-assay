// src/use.js
import * as lib from './lib.js';

export function realNamespaceCall(row) {
  lib.push(row);              // A -> calls lib.push  "import"    (correct)
}
export function plainIdent(out, k) {
  out.push(k);                // C -> no edge                     (correct)
}
export function chained(m, k, v) {
  m.getOrInit(k, []).push(v); // D -> calls lib.push  "exact-match"  WRONG
}
