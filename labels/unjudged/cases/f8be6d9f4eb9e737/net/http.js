const { BaseClient } = require('./base');
class HttpClient extends BaseClient {
  url(path) {
    return this.host + ':' + this.port + path;
  }
}
module.exports = { HttpClient };
