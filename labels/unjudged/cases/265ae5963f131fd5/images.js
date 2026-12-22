function compress(pixels, quality) {
  return pixels.filter((p, i) => i % quality === 0);
}
module.exports = { compress };
