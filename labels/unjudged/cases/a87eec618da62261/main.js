const { Client } = require('./client');
const client = new Client('prod');
console.log(client.url);
