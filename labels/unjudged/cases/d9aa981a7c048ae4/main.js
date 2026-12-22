const { format } = require('node:util');
const dates = require('./dates');
const lines = [];
function log(level, count) {
  const text = format('%s: %d items', level, count);
  lines.push(dates.format(20260102) + ' ' + text);
}
log('info', 3);
