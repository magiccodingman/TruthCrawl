const path = require("node:path");

module.exports = {
  mode: "production",
  // This is the same support floor declared by the extension manifest.
  // Source uses native modern JavaScript; no legacy browser transpilation.
  target: "browserslist:chrome >= 120",
  entry: path.resolve(__dirname, "../js/sayouSeoExtension.js"),
  output: {
    path: path.resolve(__dirname, "extension/seoTools"),
    filename: "sayouSeoExtension.js",
    clean: true
  },
  devtool: false
};
