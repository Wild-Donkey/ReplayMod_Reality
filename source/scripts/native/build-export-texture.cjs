const { buildNativeTarget } = require('./build-cmake.cjs');
const { readdirSync, statSync } = require('node:fs');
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
  const target = `export-texture${amf ? '-amf' : ''}${nativeMap ? '-map' : ''}-win`;
  const output = path.join(native, 'build', `${target}.exe`);
  const amfInclude = process.env.REPLAYMOD_AMF_SDK_INCLUDE;
  if (amf && !amfInclude) throw new Error('Set REPLAYMOD_AMF_SDK_INCLUDE to the AMF SDK include directory.');
  const mapSdk = nativeMap ? configureMapSdk() : undefined;
  if (nativeMap && !mapSdk) throw new Error('Set REPLAYMOD_MAPLIBRE_NATIVE_SDK to the extracted MapLibre Native C SDK.');
  return buildNativeTarget(target, output, {
    force: process.env.REPLAYMOD_REBUILD_NATIVE === '1',
    definitions: [
      ...(amf ? [`-DREPLAYMOD_AMF_INCLUDE=${path.resolve(amfInclude)}`] : []),
      ...(mapSdk ? [`-DREPLAYMOD_MAP_SDK=${mapSdk}`] : []),
    ],
  });
}

module.exports = buildExportTexture;
module.exports.configureMapSdk = configureMapSdk;
if (require.main === module) buildExportTexture(process.argv.includes('--amf'), process.argv.includes('--map'));
