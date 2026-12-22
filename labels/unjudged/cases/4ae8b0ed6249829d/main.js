const { walk } = require('./walk');
const { countNode, printNode, stats } = require('./visitors');
const tree = { name: 'a', children: [{ name: 'b', children: [] }] };
walk(tree, countNode);
walk(tree, printNode);
console.log(stats.nodes);
