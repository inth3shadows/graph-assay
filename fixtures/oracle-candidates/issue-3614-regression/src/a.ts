// src/a.ts
class A { run() { return 1; } }
class B extends A {
  run() {
    return super
      .run();
  }
}
