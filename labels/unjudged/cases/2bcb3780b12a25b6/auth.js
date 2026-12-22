const users = { ada: 'x1' };
function authenticate(name, pass) {
  return users[name] === pass ? { name } : null;
}
module.exports = { authenticate };
