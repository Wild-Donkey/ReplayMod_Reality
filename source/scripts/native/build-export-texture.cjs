const { execFileSync } = require('node:child_process');
const { mkdirSync, statSync } = require('node:fs');
const path = require('node:path');

function buildExportTexture(amf = false) {
  if (process.platform !== 'win32') return;
  const native = path.resolve(__dirname, '../../native');
  const source = path.join(native, 'export-texture-win.cpp');
  const output = path.join(native, amf ? 'build/export-texture-amf-win.exe' : 'build/export-texture-win.exe');
  const amfInclude = process.env.REPLAYMOD_AMF_SDK_INCLUDE;
  if (amf && !amfInclude) throw new Error('Set REPLAYMOD_AMF_SDK_INCLUDE to the AMF SDK include directory.');
  const existing = statSync(output, {throwIfNoEntry: false});
  if (!amf && existing && existing.mtimeMs >= Math.max(statSync(source).mtimeMs, statSync(__filename).mtimeMs)) return output;
  console.log('Building Windows D3D11 export helper...');
  mkdirSync(path.dirname(output), {recursive: true});
  execFileSync(process.env.CXX || 'g++.exe', ['-std=c++17', '-O2', '-static', '-municode',
    ...(amf ? ['-DREPLAYMOD_AMF', '-I', amfInclude] : []), source, '-o', output,
    '-ld3d11', '-ldxgi', '-ld3dcompiler', '-lmfplat', '-lmfreadwrite', '-lmfuuid', '-lole32', '-luuid', '-lpsapi'],
    {stdio: 'inherit', windowsHide: true});
  console.log('Windows D3D11 export helper ready.');
  return output;
}

module.exports = buildExportTexture;
if (require.main === module) buildExportTexture(process.argv.includes('--amf'));
