const log = [];
function deliver(user, text) {
  log.push(user + ': ' + text);
}
module.exports = { deliver, log };
