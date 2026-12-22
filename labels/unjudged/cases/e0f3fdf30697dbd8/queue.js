class Queue {
  constructor(limit) {
    this.limit = limit;
    this.jobs = [];
  }
  isFull() {
    return this.jobs.length >= this.limit;
  }
}
module.exports = { Queue };
