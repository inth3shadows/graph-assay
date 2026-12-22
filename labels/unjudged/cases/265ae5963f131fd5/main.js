const { compress } = require('./codec');
const { createServer } = require('./server');
const server = createServer({ compress: true, level: 6 });
server.write('hello');
console.log(compress('aaab'));
