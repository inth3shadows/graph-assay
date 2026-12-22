const seen = [];
function onOpen(name) {
  seen.push('open ' + name);
}
function onClose(name) {
  seen.push('close ' + name);
}
module.exports = { onOpen, onClose };
