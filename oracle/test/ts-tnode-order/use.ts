import { Foo } from './ctor';
import { a as b } from './box';
import { pick, P, Q } from './overload';
import { K } from './nested';

export function main(): void {
  new Foo();
  b();
  pick(1);
  new P().get(1);
  new K().run();
  new Q().put(1);
}
