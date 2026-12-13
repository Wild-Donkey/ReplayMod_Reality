const path = require('node:path');
const fs = require('node:fs');
const ts = require('typescript');

const args = process.argv.slice(2);
const modes = new Map([['--hdr10', 'hdr10'], ['--h264', 'h264'], ['--hevc', 'hevc'],
  ['--amf-hevc', 'amf-hevc'], ['--transparent', 'transparent']]);
const mode = modes.get(args[0]);
const [destination, seconds, ...extra] = mode ? args.slice(1) : args;
if (!destination || destination.startsWith('--') || extra.length) {
  console.error('Usage: node source/scripts/native/export-saved-project.cjs [--hdr10|--h264|--hevc|--amf-hevc|--transparent] <output.mp4|output.webm> [seconds]');
  process.exitCode = 1;
} else {
  require('./build-export-texture.cjs').configureMapSdk();
  require.extensions['.ts'] = (module, filename) => {
    const {outputText} = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
    });
    module._compile(outputText, filename);
  };
  const sourceRoot = path.resolve(__dirname, '../..');
  Promise.resolve().then(() => require('../../apps/desktop/src/main/exportSavedProject').exportSavedProject(
    sourceRoot, destination, seconds === undefined ? undefined : Number(seconds), mode,
  )).then(file => console.info(file)).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
