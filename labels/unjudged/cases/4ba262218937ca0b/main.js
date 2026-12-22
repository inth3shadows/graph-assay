const args = require('./args');
const ini = require('./ini');
function readBody(text) {
  const body = JSON.parse(text);
  return body.id;
}
readBody('{"id": 7}');
args.parse(['--port=80']);
ini.parse('a=1');
