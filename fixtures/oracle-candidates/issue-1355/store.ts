// store.ts
export class Store {
  private handlers = new Set<Function>();
  subscribe(cb: Function) { this.handlers.add(cb); }   // registrar (name matches, this.handlers.add)
  emit() { this.handlers.forEach(h => h()); }          // dispatcher (name matches, this.handlers.forEach)
}
