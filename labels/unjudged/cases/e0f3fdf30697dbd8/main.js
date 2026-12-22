const { Queue } = require('./queue');
const { drain } = require('./drain');
const queue = new Queue(2);
function add(job) {
  queue.jobs.push(job);
  if (queue.isFull()) {
    drain(queue);
  }
}
add('a');
add('b');
