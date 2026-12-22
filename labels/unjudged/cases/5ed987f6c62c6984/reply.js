class Reply {
  format(obj) {
    this.type = 'json';
    this.body = JSON.stringify(obj);
  }
}
module.exports = { Reply };
