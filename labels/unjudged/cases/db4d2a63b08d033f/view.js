function renderPage(title, items) {
  return '<h1>' + title + '</h1>' + items.map((i) => '<li>' + i + '</li>').join('');
}
function renderError(code) {
  return '<h1>' + code + '</h1>';
}
module.exports = { renderPage, renderError };
