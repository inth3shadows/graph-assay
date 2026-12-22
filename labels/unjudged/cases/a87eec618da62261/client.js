const { readConfig } = require('./config');
class Client {
  constructor(env) {
    const config = readConfig(env);
    this.url = config.host + ':' + config.port;
  }
}
module.exports = { Client };
