const stats = { nodes: 0, names: [] };
function countNode() {
  stats.nodes += 1;
}
function printNode(node) {
  stats.names.push(node.name);
}
module.exports = { countNode, printNode, stats };
