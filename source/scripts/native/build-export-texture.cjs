const { execFileSync } = require('node:child_process');
const { mkdirSync, readdirSync, statSync } = require('node:fs');
const path = require('node:path');

function configureMapSdk() {
  if (process.platform !== 'win32') return;
  if (process.env.REPLAYMOD_MAPLIBRE_NATIVE_SDK) {
    return process.env.REPLAYMOD_MAPLIBRE_NATIVE_SDK = path.resolve(process.env.REPLAYMOD_MAPLIBRE_NATIVE_SDK);
  }
  if (process.arch !== 'x64') return;
  const root = path.resolve(__dirname, '../../../.tools/maplibre-native-ffi');
  let entries;
  try { entries = readdirSync(root); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const versions = entries.filter(entry => /^v\d+(?:\.\d+)+$/.test(entry))
    .sort((a, b) => b.localeCompare(a, 'en', {numeric: true}));
  for (const version of versions) {
    const candidate = path.join(root, version, 'maplibre-native-c-windows-x64');
    const required = ['include/maplibre_native_c.h', 'lib/maplibre-native-c.lib', 'bin/maplibre-native-c.dll'];
    if (required.every(file => statSync(path.join(candidate, file), {throwIfNoEntry: false})?.isFile())) {
      process.env.REPLAYMOD_MAPLIBRE_NATIVE_SDK = candidate;
      return candidate;
    }
  }
}

function buildExportTexture(amf = false, nativeMap = false) {
  if (process.platform !== 'win32') return;
  const native = path.resolve(__dirname, '../../native');
  const source = path.join(native, 'export-texture-win.cpp');
  const output = path.join(native, `build/export-texture${amf ? '-amf' : ''}${nativeMap ? '-map' : ''}-win.exe`);
  const amfInclude = process.env.REPLAYMOD_AMF_SDK_INCLUDE;
  if (amf && !amfInclude) throw new Error('Set REPLAYMOD_AMF_SDK_INCLUDE to the AMF SDK include directory.');
  const mapSdk = nativeMap ? configureMapSdk() : undefined;
  if (nativeMap && !mapSdk) throw new Error('Set REPLAYMOD_MAPLIBRE_NATIVE_SDK to the extracted MapLibre Native C SDK.');
  const existing = statSync(output, {throwIfNoEntry: false});
  const inputs = [source, path.join(native, 'instrument-overlay-win.h'), path.join(native, 'minimap-trail.h'),
    path.join(native, 'hdr10-overlay-win.h'), __filename];
  const metrics = path.join(native, 'core', 'timeline_metrics.cpp');
  inputs.push(metrics, path.join(native, "core", "timeline_metrics.h"), path.join(native, "core", "location_dataset.h"),
    path.join(native, "core", "map_rotation.h"));
  if (nativeMap) inputs.push(path.join(native, 'map-renderer.h'), path.join(native, 'interactive-map-renderer.h'),
    path.join(native, 'transit-selector.h'),
    path.join(native, 'terrain-meter.h'), path.join(native, 'native-json.h'),

    path.join(mapSdk, 'include', 'maplibre_native_c.h'),
    path.join(mapSdk, 'lib', 'maplibre-native-c.lib'));
  if (amf) inputs.push(path.join(amfInclude, 'core', 'Factory.h'), path.join(amfInclude, 'components', 'VideoEncoderVCE.h'),
    path.join(amfInclude, 'components', 'VideoEncoderHEVC.h'));
  if (process.env.REPLAYMOD_REBUILD_NATIVE !== '1' && existing &&
      existing.mtimeMs >= Math.max(...inputs.map(file => statSync(file).mtimeMs))) return output;
  console.log('Building Windows D3D11 export helper...');
  mkdirSync(path.dirname(output), {recursive: true});
  execFileSync(process.env.CXX || 'g++.exe', ['-std=c++17', '-O2', '-static', '-municode',
    ...(amf ? ['-DREPLAYMOD_AMF', '-I', amfInclude] : []),
    ...(nativeMap ? ['-DREPLAYMOD_NATIVE_MAP', '-I', path.join(mapSdk, 'include')] : []), source,
    metrics, '-o', output,
    ...(nativeMap ? [path.join(mapSdk, 'lib', 'maplibre-native-c.lib')] : []),
    '-ld3d11', '-ldxgi', '-ld3dcompiler', '-ld2d1', '-ldwrite', '-lmfplat', '-lmfreadwrite', '-lmfuuid', '-lole32', '-luuid', '-lpsapi'],
    {stdio: 'inherit', windowsHide: true});
  console.log('Windows D3D11 export helper ready.');
  return output;
}

module.exports = buildExportTexture;
module.exports.configureMapSdk = configureMapSdk;
if (require.main === module) buildExportTexture(process.argv.includes('--amf'), process.argv.includes('--map'));
