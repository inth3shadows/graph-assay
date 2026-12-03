export class Repo { save(): void {} }
export class Svc { getRepo(): Repo { return new Repo(); } }
export type S = Svc;
export function make(): S { return new Svc(); }
