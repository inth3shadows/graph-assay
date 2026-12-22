function parse(text) {
  return text.split('\n').map((l) => l.split('='));
}
module.exports = { parse };
