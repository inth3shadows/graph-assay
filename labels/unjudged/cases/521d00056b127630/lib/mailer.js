class Mailer {
  constructor(to) {
    this.to = to;
    this.queue = [];
  }
  send(text) {
    this.queue.push([this.to, text]);
  }
}
exports.Mailer = Mailer;
