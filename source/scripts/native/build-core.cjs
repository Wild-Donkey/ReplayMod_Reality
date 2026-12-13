const { execFileSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, renameSync, rmSync, statSync } = require('node:fs');
const path = require('node:path');

const windows = process.platform === 'win32';
const resource = `native/build/replaymod-core${windows ? '.exe' : ''}`;

function buildCore(force = false, outputOverride) {
  const root = path.resolve(__dirname, '../..');
  const core = path.join(root, 'native/core');
  const sources = ['main.cpp', 'dataset_service.cpp', 'flight_detection.cpp', 'flight_ground.cpp', 'footprint_lod.cpp', 'location_csv.cpp', 'terrain_tiles.cpp', 'timeline_metrics.cpp', 'trajectory_columns.cpp', 'trajectory_fit.cpp', 'trajectory_seed.cpp', 'trajectory_solver.cpp', '../vendor/lodepng/lodepng.cpp'].map(file => path.join(core, file));
  const inputs = [...sources, ...['dataset_service.h', 'location_dataset.h', 'flight_detection.h', 'flight_ground.h', 'footprint_lod.h', 'location_csv.h', 'terrain_tiles.h', 'timeline_metrics.h', 'trajectory_columns.h', 'trajectory_fit.h', 'trajectory_seed.h', 'trajectory_solver.h', '../vendor/lodepng/lodepng.h'].map(file => path.join(core, file)), __filename];
  const output = outputOverride ? path.resolve(outputOverride) : path.join(root, resource);
  const existing = statSync(output, { throwIfNoEntry: false });
  if (!force && existing && existing.mtimeMs >= Math.max(...inputs.map(file => statSync(file).mtimeMs))) return output;

  const directory = path.dirname(output);
  mkdirSync(directory, { recursive: true });
  const staging = mkdtempSync(path.join(directory, 'core-build-'));
  const binary = path.join(staging, path.basename(output));
  const compiler = process.env.CXX || (windows ? 'g++.exe' : 'c++');
  const flags = windows ? ['-static', '-pthread'] : process.platform === 'darwin' ? ['-mmacosx-version-min=11.0'] : ['-pthread'];
  try {
    console.log('Building C++ core...');
    execFileSync(compiler, ['-std=c++17', '-O2', '-ffp-contract=off', ...flags, ...sources, '-o', binary], { stdio: 'inherit', windowsHide: true });
    renameSync(binary, output);
    console.log('C++ core ready.');
  } catch (error) {
    if (error.code === 'ENOENT' && error.path === compiler)
      throw new Error(`C++17 compiler not found (${compiler}). Install a compiler or set CXX to its executable.`, { cause: error });
    throw error;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return output;
}

module.exports = { buildCore, resource };
if (require.main === module) buildCore();
