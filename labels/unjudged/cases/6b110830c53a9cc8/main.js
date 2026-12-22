const { Bus } = require('./bus');
const { refresh, state } = require('./panel');
const bus = new Bus();
function wire() {
  bus.on('open', refresh);
  return bus.count('open');
}
wire();
bus.emit('open', 3);
console.log(state.version);
