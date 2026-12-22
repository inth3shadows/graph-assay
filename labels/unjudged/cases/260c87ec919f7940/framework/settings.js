class Settings {
  constructor() {
    this.values = {};
  }
  put(name, value) {
    this.values[name] = value;
  }
}
exports.Settings = Settings;
