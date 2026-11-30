const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
function buildScrollInput(force = false) {
  if (process.platform !== 'darwin' && process.platform !== 'win32') return;
  const target = path.join(root, 'native/build');
  fs.mkdirSync(target, { recursive: true });
  if (process.platform === 'win32') {
    const source = path.join(root, 'native/scroll-input-win.cpp');
    const output = path.join(target, 'scroll-input-win.node');
    if (!force && fs.existsSync(output) && fs.statSync(output).mtimeMs >= Math.max(fs.statSync(source).mtimeMs, fs.statSync(__filename).mtimeMs)) return;
    execFileSync('g++.exe', ['-std=c++17', '-O2', '-shared', '-static', source, '-o', output, '-lole32', '-lcomctl32', '-luser32'], { stdio: 'inherit', windowsHide: true });
    return;
  }
  const nodeInclude = process.env.REPLAYMOD_NODE_HEADERS || [
    path.resolve(root, '../.tools/node/include/node'),
    path.resolve(path.dirname(process.execPath), '../include/node'),
  ].find(directory => fs.existsSync(path.join(directory, 'node_api.h')));
  if (!nodeInclude) throw new Error('Node.js headers not found. Set REPLAYMOD_NODE_HEADERS to the directory containing node_api.h.');
  execFileSync('/usr/bin/clang++', [
    '-std=c++17', '-fobjc-arc', '-bundle', '-undefined', 'dynamic_lookup',
    '-framework', 'AppKit', '-mmacosx-version-min=11.0', `-I${nodeInclude}`,
    path.join(root, 'native/scroll-input.mm'),
    '-o', path.join(target, 'scroll-input.node'),
  ], { stdio: 'inherit' });
}
module.exports = buildScrollInput;
if (require.main === module) buildScrollInput();

