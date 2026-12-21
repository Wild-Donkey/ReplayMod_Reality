const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');

const sdk = process.env.WASI_SDK_PATH;
if (!sdk) throw new Error('Set WASI_SDK_PATH to the WASI SDK installation.');
const root = path.resolve(__dirname, '../..');
const core = path.join(root, 'native/core');
const target = path.join(root, 'apps/desktop/src/renderer/features/map');
const staging = mkdtempSync(path.join(tmpdir(), 'replay-terrain-build-'));
const output = path.join(staging, 'terrainEngine.wasm');
try {
  execFileSync(path.join(sdk, 'bin', process.platform === 'win32' ? 'clang++.exe' : 'clang++'), [
    '-std=c++20', '-fno-exceptions', '-O3', '-flto', '-ffp-contract=off', '-mexec-model=reactor',
    '-DLODEPNG_NO_COMPILE_DISK',
    '-Wl,--strip-all,--export=terrain_request,--export=terrain_evaluate,--export=terrain_response',
    path.join(core, 'terrain_wasm.cpp'), path.join(core, 'terrain_tiles.cpp'),
    path.join(core, '../vendor/lodepng/lodepng.cpp'), '-o', output,
  ], {stdio: 'inherit'});
  writeFileSync(path.join(target, 'terrainEngine.wasm'), readFileSync(output));
} finally {
  rmSync(staging, {recursive: true, force: true});
}
