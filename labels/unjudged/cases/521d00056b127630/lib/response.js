function Response() {
  this.body = [];
}
Response.prototype.send = function send(body) {
  this.body.push(body);
  return this;
};
exports.Response = Response;
