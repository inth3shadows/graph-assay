const { basename } = require('node:path');
function title(file) {
  const name = basename(file, '.md');
  return name.replace(/-/g, ' ');
}
title('/docs/getting-started.md');
