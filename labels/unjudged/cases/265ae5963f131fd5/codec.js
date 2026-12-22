function compress(text) {
  return text.replace(/(.)\1+/g, (run, ch) => ch + run.length);
}
module.exports = { compress };
