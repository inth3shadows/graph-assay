// SPEC §5 `local-module-alias`: a local whose own binding is a dynamic import or require, in any of
// the forms compiled and hand-written code use. A subject that follows the local into the module is
// fine (tolerant match).
async function destructured() {
  const { helper } = await import('./lib.js');
  return helper();
}
async function parenthesised() {
  const helper = (await import('./lib.js')).helper;
  return helper();
}
function wrapped() {
  const helper = __importDefault(require('./lib.js')).helper;
  return helper();
}
function cast() {
  const helper = /** @type {() => number} */ (require('./lib.js').helper);
  return helper();
}
function chosen(flag) {
  const helper = flag ? require('./lib.js').helper : () => 0;
  return helper();
}
function __importDefault(m) { return m; }
module.exports = { destructured, parenthesised, wrapped, cast, chosen };
