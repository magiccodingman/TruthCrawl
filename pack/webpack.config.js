const path = require("path");

module.exports = {
  mode: "production",
  entry: path.resolve(__dirname, "../js/sayouSeoExtension.js"),
  output: {
    path: path.resolve(__dirname, "extension/seoTools"),
    filename: "sayouSeoExtension.js",
    clean: true // ✅ keep this
  },
  resolve: {
    modules: [
      path.resolve(__dirname, "node_modules"), // explicitly tell it where to look
      "node_modules", // fallback (this helps prevent breakage if you move things)
    ]
  },
  module: {
    rules: [
      {
        test: /\.js$/,
        exclude: /node_modules/,
        use: {
          loader: "babel-loader",
          options: {
            presets: ["@babel/preset-env"]
          }
        }
      }
    ]
  },
  devtool: false
};
