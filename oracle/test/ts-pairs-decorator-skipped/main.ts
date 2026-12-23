interface Handlers { deco(target: unknown): void }
const h = make({
  deco(target) {
  },
});
function make(x: Handlers): Handlers { return x; }
@h.deco
class Box {}
