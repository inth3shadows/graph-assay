// The subject names the constructor like its class (patched): both are named as the call `new Foo()`. The class
// holds the definition without the slack, the constructor only through it: `>class`.
export class Foo {
  v = 0;
  constructor() {
    this.v = 1;
  }
}
