const { Reply } = require('./reply');
const { format } = require('./paths');
function show(user) {
  const reply = new Reply();
  reply.format(user);
  return reply.type;
}
show({ name: 'ada' });
format('/a/b');
