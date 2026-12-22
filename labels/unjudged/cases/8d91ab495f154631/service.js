const { openSocket } = require('./socket');
class Service {
  constructor(name) {
    this.name = name;
    this.state = 'idle';
  }
  start() {
    this.socket = openSocket(this.name);
    this.state = 'running';
  }
}
module.exports = { Service };
