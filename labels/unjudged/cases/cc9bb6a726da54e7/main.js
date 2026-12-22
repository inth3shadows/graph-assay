const utils = require('./lib/utils');
const seen = {};
function accept(header) {
  const type = utils.normalizeType(header);
  seen[type.value] = type.params;
  return type;
}
accept('text/html;q=0.5');
accept('json');
