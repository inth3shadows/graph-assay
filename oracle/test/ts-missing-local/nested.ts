// SPEC §1: a function nested in another, or an object literal's method, is a definition in the project,
// so a call to it is a recall unit as it is a precision unit (forward). A local alias of something
// else (`const max = Math.max`) defines nothing callable of its own: no unit.
export function outer(): number {
  function inner(): number { return 1; }
  const arrow = (x: number) => x + 1;
  const max = Math.max;
  return inner() + arrow(2) + max(1, 2);
}

export const api = {
  list(): number[] { return []; },
  count: (): number => 0,
};

export function useApi(): number {
  return api.list().length + api.count();
}

export function missed(): number {
  function hidden(): number { return 2; }
  return hidden();
}
