class Stream {
  constructor(items) {
    this.items = items;
  }
  filter(keep) {
    const out = [];
    for (const item of this.items) if (keep(item)) out.push(item);
    return new Stream(out);
  }
}
module.exports = { Stream };
