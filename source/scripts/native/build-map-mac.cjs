const fs = require('node:fs');
const path = require('node:path');
const {buildNativeTarget} = require('./build-cmake.cjs');

function buildMacMap(force = false) {
  const root = path.resolve(__dirname, '../..');
  const version = 'v0.202612.2';
  const sdk = path.resolve(process.env.REPLAYMOD_MAPLIBRE_NATIVE_SDK ||
    path.join(root, '../.tools/maplibre-native-ffi', version, 'MaplibreNativeC.xcframework'));
  const framework = sdk.endsWith('.framework') ? sdk : path.join(sdk, 'macos-arm64_x86_64/MaplibreNativeC.framework');
  if (!fs.existsSync(path.join(framework, 'Headers/maplibre_native_c/render_session.h')) ||
      !fs.existsSync(path.join(framework, 'MaplibreNativeC'))) {
    throw new Error(`The macOS C++ map requires MapLibre Native FFI ${version}. Set REPLAYMOD_MAPLIBRE_NATIVE_SDK to its extracted MaplibreNativeC.xcframework.`);
  }
  const output = path.join(root, 'native/build/interactive-map-mac');
  const bundledFramework = path.join(path.dirname(output), 'MaplibreNativeC.framework');
  buildNativeTarget('interactive-map-mac', output, {force, definitions: [`-DREPLAYMOD_MAP_FRAMEWORK=${framework}`, "-DCMAKE_OSX_DEPLOYMENT_TARGET=14.3"]});
  const sourceBinary = fs.statSync(path.join(framework, 'MaplibreNativeC'));
  const bundledBinary = fs.statSync(path.join(bundledFramework, 'MaplibreNativeC'), {throwIfNoEntry: false});
  if (!bundledBinary || sourceBinary.size !== bundledBinary.size ||
      Math.trunc(sourceBinary.mtimeMs) !== Math.trunc(bundledBinary.mtimeMs)) {
    // Copy the versioned framework with relative symlinks intact.
    if (fs.existsSync(bundledFramework)) fs.rmSync(bundledFramework, {recursive: true});
    fs.cpSync(framework, bundledFramework, {recursive: true, verbatimSymlinks: true, preserveTimestamps: true});
  }
  return [output, bundledFramework];
}

module.exports = {buildMacMap};
if (require.main === module) buildMacMap();
