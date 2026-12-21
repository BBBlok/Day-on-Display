// Две ESM-точки входа; HTML и статические ресурсы выдаются из единственных исходных шаблонов.
const fs = require('node:fs');
const path = require('node:path');
const { DefinePlugin } = require('webpack');
const pages = { wallpaper: 'index.html', editor: 'tasks-editor.html' };
const resources = [
  'style.css', 'tasks.css', 'tasks-icon-192.png',
  'support-donationalerts.png',
];
const entry = { wallpaper: './js/app.js', editor: './js/tasks/entry.js' };

module.exports = (env, argv) => {
  const html = Object.fromEntries(Object.entries(pages).map(([name, file]) => [name, fs.readFileSync(path.join(__dirname, file), 'utf8')]));
  return {
    context: __dirname,
    target: 'web',
    entry,
    output: { path: path.join(__dirname, 'work', argv.mode === 'development' ? 'web-debug' : 'web-preview'), filename: '[name].bundle.js', clean: true },
    devtool: argv.mode === 'development' ? 'source-map' : false,
    optimization: { splitChunks: false, runtimeChunk: false },
    // Бюджет локального приложения, а не замер FPS: рост JS/CSS по-прежнему вызывает предупреждение. Каталожное preview страницы не загружают.
    performance: {
      hints: argv.mode === 'production' ? 'warning' : false,
      maxAssetSize: 384 * 1024,
      maxEntrypointSize: 384 * 1024,
      assetFilter: (_file, _source, info) => !info.development,
    },
    plugins: [
      new DefinePlugin({
        DOD_STARTUP: 'false',
        DOD_SUPPORT_DATA: 'null',
        DOD_CEF_CANDIDATE: 'true',
      }), {
      apply(compiler) {
        compiler.hooks.thisCompilation.tap('DodPages', compilation => {
          compilation.hooks.processAssets.tap({ name: 'DodPages', stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
            const emit = (file, source) => compilation.emitAsset(file, new compiler.webpack.sources.RawSource(source));
            for (const [name, file] of Object.entries(pages)) {
              const tag = `<script type="module" src="${entry[name].slice(2)}"></script>`;
              if (!html[name].includes(tag) || [...html[name].matchAll(/<script\b/g)].length !== 1) throw Error(`Expected one ESM entry in ${file}`);
              emit(file, html[name].replace(tag, `<script src="${name}.bundle.js"></script>`));
              compilation.fileDependencies.add(path.join(__dirname, file));
            }
            // Закрытый список исключает сервер, помощники, приватные документы и данные пользователя из веб-сборки.
            for (const file of resources) {
              const absolute = path.join(__dirname, file);
              emit(file, fs.readFileSync(absolute));
              compilation.fileDependencies.add(absolute);
            }
          });
        });
      },
    }],
  };
};
