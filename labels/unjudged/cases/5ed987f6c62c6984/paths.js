function format(path) {
  return path.split('/').filter(Boolean).join(' > ');
}
module.exports = { format };
