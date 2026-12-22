function drain(queue) {
  while (queue.jobs.length) queue.jobs.pop();
}
module.exports = { drain };
