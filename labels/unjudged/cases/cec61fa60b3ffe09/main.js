const { format } = require('./dates');
const money = require('./money');
function invoiceLine(item) {
  const day = format(item.day);
  return day + ' ' + money.format(item.cents);
}
invoiceLine({ day: 20260301, cents: 1250 });
