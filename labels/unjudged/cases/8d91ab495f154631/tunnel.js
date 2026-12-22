function openSocket(host, port) {
  return { host, port, secure: true };
}
module.exports = { openSocket };
