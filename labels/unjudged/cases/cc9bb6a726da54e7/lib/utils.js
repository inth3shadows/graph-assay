const table = { json: 'application/json', html: 'text/html' };
exports.normalizeType = function (type) {
  const parts = type.split(';');
  const value = parts[0].includes('/') ? parts[0] : table[parts[0]];
  return { value, params: parts.slice(1) };
};
exports.lookup = function (ext) {
  return table[ext];
};
