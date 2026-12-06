// z_real.ts
import { Store } from './store';
export class Real {
  store = new Store();
  init() { this.store.subscribe(this.triggerRender); } // registers Real's own triggerRender
  triggerRender() { return 'REAL — the one actually registered'; }
}
