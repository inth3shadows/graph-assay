function format(n) {
  const s = String(n);
  return [s.slice(0, 4), s.slice(4, 6), s.slice(6)].join('-');
}
module.exports = { format };
