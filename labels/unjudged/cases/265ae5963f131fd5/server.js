function createServer(options) {
  const sent = [];
  return {
    options,
    write(text) {
      sent.push(options.compress ? text.trim() : text);
    },
  };
}
module.exports = { createServer };
