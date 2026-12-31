const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync} = require('node:fs');
const {availableParallelism, tmpdir} = require('node:os');
const path = require('node:path');

const native = path.resolve(__dirname, '../../native');

function buildNativeTarget(target, output, {force = false, isolated = false, definitions = []} = {}) {
  const windows = process.platform === 'win32';
  const compiler = process.env.CXX || (windows ? 'g++.exe' : 'c++');
  const mac = process.platform === 'darwin';
  const useMake = mac && !process.env.PATH.split(path.delimiter).some(dir => existsSync(path.join(dir, 'ninja')));
  const generator = useMake ? 'Unix Makefiles' : 'Ninja';
  const settings = [
    '-G', generator, `-DCMAKE_CXX_COMPILER=${compiler}`,
    ...(mac ? ['-DCMAKE_OSX_DEPLOYMENT_TARGET=11.0'] : []),
    `-DREPLAYMOD_NATIVE_TARGET=${target}`, ...definitions,
  ];
  const key = createHash('sha256').update(JSON.stringify([native, output, process.platform, process.arch, settings]))
    .digest('hex').slice(0, 20);
  const build = isolated
    ? path.join(path.dirname(output), `.cmake-${key}`)
    : path.join(tmpdir(), 'replaymod-native-build', key);
  const run = args => {
    try {
      execFileSync('cmake', args, {
        stdio: 'inherit', windowsHide: true,
        env: {...process.env, NINJA_STATUS: process.env.NINJA_STATUS ?? '[%f/%t %p] '},
      });
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('CMake was not found on PATH. Install CMake to build ReplayMod Reality.', {cause: error});
      throw new Error(`C++ build failed for ${target}. Check CMake, ${generator} and the compiler (${compiler}).`, {cause: error});
    }
  };

  console.log(`Building ${target}...`);
  const buildFile = path.join(build, useMake ? 'Makefile' : 'build.ninja');
  const cacheFile = path.join(build, 'CMakeCache.txt');
  // Make also needs this generated file when reusing a cached build directory.
  const dependencyTimestamp = path.join(build, 'CMakeFiles', `${target}.dir`, 'compiler_depend.ts');
  if (!existsSync(buildFile) || !existsSync(cacheFile) ||
      (useMake && !existsSync(dependencyTimestamp))) {
    run(['-S', native, '-B', build, ...settings]);
  }
  run(['--build', build, '--target', target,
    ...(useMake ? ['--parallel', String(availableParallelism())] : []),
    ...(force ? ['--clean-first'] : []),
  ]);
  const binary = path.join(build, 'bin', target + (windows ? '.exe' : ''));
  if (existsSync(output) && readFileSync(output).equals(readFileSync(binary))) return output;

  const directory = path.dirname(output);
  mkdirSync(directory, {recursive: true});
  // Stage on the destination volume, including when the build cache is on another drive.
  const staging = mkdtempSync(path.join(directory, 'native-publish-'));
  const staged = path.join(staging, path.basename(output));
  try {
    copyFileSync(binary, staged);
    renameSync(staged, output);
  } finally {
    if (existsSync(staged)) unlinkSync(staged);
    rmdirSync(staging);
  }
  return output;
}

module.exports = {buildNativeTarget};
