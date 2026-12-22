const { Client } = require('./net');
function connect(host) {
  const client = new Client(host, 443);
  return client.url('/status');
}
connect('example.org');
