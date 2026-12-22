const { Settings } = require('./settings');
function createApplication() {
  const settings = new Settings();
  return {
    set(name, value) {
      settings.put(name, value);
      return this;
    },
  };
}
module.exports = createApplication;
