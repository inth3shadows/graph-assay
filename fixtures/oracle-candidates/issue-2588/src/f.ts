export function buildNote() { return { id: 1 }; }
export function renderWithNote(note = buildNote()) {
  return note.id;
}
export const arrow = (note = buildNote()) => note.id;
export class K { m(note = buildNote()) { return note.id; } }
export function destr({ n } = buildNote() as any) { return n; }
export function inBody() { const note = buildNote(); return note.id; }
