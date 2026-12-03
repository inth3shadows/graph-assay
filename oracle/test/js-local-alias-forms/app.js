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
// Review round 2: a binding that is not the local's own import stays local-shadow (a default parameter,
// a later statement without semicolons, an arrow in a declarator list); comments and strings in the
// initializer do not hide one that is.
function outerDefault() {
  function helper(n = 1) {
    return require('./lib.js').helper(n);
  }
  return helper();
}
function outerAsi() {
  const helper = makeHelper()
  const lib = require('./lib.js')
  lib.helper()
  return helper()
}
function makeHelper() { return () => 1 }
function outerMulti() {
  var a = 1, helper = (x) => require('./lib.js').helper(x);
  return helper(a);
}
function outerComment() {
  const helper = // lazy
    (0, require('./lib.js').helper);
  return helper();
}
function outerUrl(flag) {
  const helper = flag ? 'http://x' : require('./lib.js').helper;
  return helper();
}
function outerSemi() {
  const helper = 'a;b' && require('./lib.js').helper;
  return helper();
}
module.exports = { destructured, parenthesised, wrapped, cast, chosen, outerDefault, outerAsi, outerMulti, outerComment, outerUrl, outerSemi };
// Review round 3: `module.require` is a require; any other object's `.require` is not.
function viaModule() {
  const helper = module.require('./lib.js').helper;
  return helper();
}
function viaOther(loader) {
  const helper = loader.require('./lib.js').helper;
  return helper();
}
module.exports.viaModule = viaModule;
module.exports.viaOther = viaOther;
