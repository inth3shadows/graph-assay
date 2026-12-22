class Bus {
  constructor() {
    this.handlers = {};
  }
  on(name, fn) {
    (this.handlers[name] ||= []).push(fn);
  }
  count(name) {
    return (this.handlers[name] || []).length;
  }
  emit(name, value) {
    for (const fn of this.handlers[name] || []) fn(value);
  }
}
module.exports = { Bus };
