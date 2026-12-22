const { StringDecoder: Parser } = require('node:string_decoder');
function read(bytes) {
  const parser = new Parser('utf8');
  return parser.write(bytes);
}
read(Buffer.from('ok'));
