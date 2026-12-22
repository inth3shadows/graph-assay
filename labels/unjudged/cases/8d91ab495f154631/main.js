const { Service } = require('./service');
const service = new Service('mail');
function main() {
  service.start();
  return service.state;
}
main();
