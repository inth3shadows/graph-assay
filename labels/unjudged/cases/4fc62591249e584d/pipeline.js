class Pipeline {
  constructor(kind) {
    this.kind = kind;
    this.steps = [];
  }
  named(name) {
    this.name = name;
    return this;
  }
  use(step) {
    this.steps.push(step);
    return this;
  }
  run(value) {
    return this.steps.reduce((v, step) => step(v), value);
  }
}
module.exports = { createPipeline: (kind) => new Pipeline(kind) };
