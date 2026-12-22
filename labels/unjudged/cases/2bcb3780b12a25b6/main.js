const { createApp } = require('./app');
const { authenticate } = require('./auth');
const app = createApp();
app.post('/login', function (req, reply) {
  if (!req.body) return reply(400);
  const user = authenticate(req.body.name, req.body.pass);
  reply(user ? 200 : 401);
});
app.dispatch('/login', { body: { name: 'ada', pass: 'x1' } });
