const { Response } = require('./lib/response');
const { Mailer } = require('./lib/mailer');
const mailer = new Mailer('ops');
Response.prototype.greet = function (who) {
  this.send('hello ' + who);
  return mailer.queue.length;
};
const res = new Response();
res.greet('ada');
mailer.send('started');
