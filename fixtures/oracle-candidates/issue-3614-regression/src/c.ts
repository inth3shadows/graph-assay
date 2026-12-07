// src/c.ts
function save() { return 0; }
class C {
  save() { return 1; }
  go() {
    return this?.
      save();
  }
}
