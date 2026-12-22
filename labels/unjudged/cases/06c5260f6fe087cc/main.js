const transport = require('./transport');
function notify(users, text) {
  const send = transport.deliver;
  for (const user of users) {
    send(user, text);
  }
  return transport.log.length;
}
notify(['kim', 'lee'], 'maintenance at noon');
