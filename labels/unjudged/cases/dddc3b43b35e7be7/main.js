const { JobQueue } = require('./queue');
function boot(settings) {
  const queue = new JobQueue(settings.workers);
  queue.push({ id: 1 });
  return queue;
}
boot({ workers: 2 });
