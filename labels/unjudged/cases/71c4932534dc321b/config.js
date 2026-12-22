function readLimits(env) {
  return { body: Number(env.MAX_BODY), headers: Number(env.MAX_HEADERS || 40) };
}
module.exports = { readLimits };
