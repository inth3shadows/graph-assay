const known = { prod: { host: 'db1', port: 5432 }, dev: { host: 'localhost', port: 5433 } };
function readConfig(env) {
  return known[env];
}
module.exports = { readConfig };
