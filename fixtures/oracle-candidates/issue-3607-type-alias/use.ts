import { make } from './svc';
export function run() { const svc = make(); const repo = svc.getRepo(); repo.save(); }
