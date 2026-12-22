const { commands } = require('./commands');
function execute(line) {
  const [verb, arg] = line.split(' ');
  if (verb !== 'open') return null;
  return commands.open(arg);
}
execute('open north');
execute('close north');
