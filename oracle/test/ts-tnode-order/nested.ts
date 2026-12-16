// A nested function named like the method holds the method's definition only through the definition slack
// (it starts two lines below it); the method holds it without the slack and wins, though the nested span is inner.
export class K {
  run(): () => number {
    return (
      function run() { return 1; }
    );
  }
}
