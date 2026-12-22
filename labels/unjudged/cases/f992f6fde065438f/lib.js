const { Script: Parser } = require('node:vm');
exports.evaluate = (code) => new Parser(code).runInNewContext();
