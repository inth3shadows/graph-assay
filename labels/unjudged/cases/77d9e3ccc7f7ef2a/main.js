const { EventEmitter } = require('node:events');
const { onClose, onOpen } = require('./events');
const door = new EventEmitter();
door.on('open', onOpen);
door.on('close', onClose);
function shut() {
  door.emit('close', 'front');
}
shut();
