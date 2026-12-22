function openSocket(name) {
  return { path: '/run/' + name + '.sock' };
}
module.exports = { openSocket };
