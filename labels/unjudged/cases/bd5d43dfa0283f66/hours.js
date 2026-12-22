function sumHours(days) {
  let n = 0;
  for (const d of days) n += d;
  return n;
}
module.exports = { sumHours };
