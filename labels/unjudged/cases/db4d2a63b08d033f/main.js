const { renderPage: draw } = require('./view');
function show(title) {
  const html = draw(title, ['one', 'two']);
  return html.length;
}
show('Index');
