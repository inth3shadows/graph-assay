const { listen } = require('./server');
const { readLimits } = require('./config');
function run(env) {
  const server = listen(
    env.PORT,
    readLimits(env),
  );
  return server.limits.body;
}
run({ PORT: 8080, MAX_BODY: '100' });
