const { Router } = require('./router');
const router = new Router();
function setup() {
  router.route('/pets')
    .get((id) => id)
    .post((pet) => pet.name);
  return router.routes.length;
}
setup();
