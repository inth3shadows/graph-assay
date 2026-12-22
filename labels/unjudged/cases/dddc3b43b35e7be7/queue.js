class JobQueue {
  constructor(workers) {
    this.workers = workers;
    this.jobs = [];
  }
  push(job) {
    this.jobs.push(job);
  }
}
module.exports = { JobQueue };
