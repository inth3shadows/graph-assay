function parse(argv) {
  return Object.fromEntries(argv.map((a) => a.replace('--', '').split('=')));
}
module.exports = { parse };
