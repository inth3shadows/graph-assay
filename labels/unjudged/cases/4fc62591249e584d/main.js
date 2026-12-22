const { createPipeline } = require('./pipeline');
const { Registry } = require('./registry');
const trim = (s) => s.trim();
const pipe = createPipeline('text')
  .named('clean')
  .use(trim);
pipe.run(' a ');
new Registry().use('plugin');
