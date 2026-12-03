import { makeViewport } from './viewport.js';
export function run() { let context = document.createElement('canvas'); context = makeViewport(); context.translate(1, 2); }
