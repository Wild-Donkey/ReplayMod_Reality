const assert = require('node:assert/strict');
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

async function check() {
  const source = path.resolve(__dirname, '../..');
  process.chdir(source);
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-package-check-'));
  try {
    if (process.platform === 'darwin') {
      require('@electron/packager/dist/unzip').extractElectronZip = (zip, directory) =>
        promisify(execFile)('/usr/bin/ditto', ['-x', '-k', zip, directory]);
    }
    const forge = require('@electron-forge/core').api;
    await forge.package({ dir: source, outDir: output });
    const { platform, arch } = process;
    const targets = fs.readdirSync(output, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.endsWith(`-${platform}-${arch}`));
    assert.equal(targets.length, 1, 'Expected one package for the host platform and architecture');
    const packagedPath = path.join(output, targets[0].name);
    const resources = platform === 'darwin'
      ? path.join(packagedPath, 'ReplayMod Reality.app', 'Contents', 'Resources')
      : path.join(packagedPath, 'resources');
    const executable = path.join(resources, platform === 'win32' ? 'replaymod-core.exe' : 'replaymod-core');
    const run = spawnSync(executable, [], { input: 'hello 1\nping\n', encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /^ready 1\r?\npong\r?\n$/);
    console.log(`Packaged ${platform}/${arch} core passed handshake, ping and EOF shutdown.`);
    if (platform === 'darwin') {
      const map = spawnSync(path.join(resources, 'interactive-map-mac'),
        ['--interactive-map', '32', '32', '1', '0'], {
          input: '{"version":8,"sources":{},"layers":[]}\n', encoding: 'utf8', timeout: 10000,
        });
      assert.ifError(map.error);
      assert.equal(map.status, 0, map.stderr);
      console.log('Packaged macOS C++ map executable loads its bundled MapLibre framework.');
    }
    if (platform === 'win32') {
      const hdr = fs.readFileSync(path.join(resources, 'hdr-display.exe'));
      assert.equal(hdr.toString('ascii', 0, 2), 'MZ', 'Expected a packaged Windows HDR executable');
      console.log('Packaged Windows HDR executable is present.');
      const gpuExporter = fs.readFileSync(path.join(resources, 'export-texture-win.exe'));
      assert.equal(gpuExporter.toString('ascii', 0, 2), 'MZ', 'Expected a packaged Windows GPU export executable');
      if (fs.existsSync(path.resolve(source, '../.tools/exiftool/exiftool.exe')) &&
          fs.existsSync(path.resolve(source, '../.tools/exiftool/exiftool_files'))) {
        const exiftool = spawnSync(path.join(resources, 'exiftool.exe'), ['-ver'], {encoding: 'utf8', timeout: 30000, windowsHide: true});
        assert.ifError(exiftool.error);
        assert.equal(exiftool.status, 0, exiftool.stderr);
        assert.match(exiftool.stdout.trim(), /^\d+\.\d+$/);
        console.log(`Packaged Windows ExifTool ${exiftool.stdout.trim()} is runnable.`);
      }
      if (arch === 'x64') {
        const python = path.join(resources, 'speech-runtime', 'python', 'python.exe');
        const speech = spawnSync(python, ['-B', '-I', '-c', 'from qwen_asr import Qwen3ASRModel, Qwen3ForcedAligner; import soundfile'], { encoding: 'utf8', timeout: 120000, windowsHide: true });
        assert.ifError(speech.error);
        assert.equal(speech.status, 0, speech.stderr);
        assert(fs.existsSync(path.join(resources, 'speech', 'worker.py')));
        console.log('Packaged Windows speech runtime and worker are present.');
      }
      const results = await forge.make({ dir: source, outDir: output, skipPackage: true });
      const artifacts = results.flatMap(result => result.artifacts);
      assert.equal(artifacts.length, 1, 'Expected one Windows distributable');
      const [zip] = artifacts;
      assert.equal(path.extname(zip), '.zip');
      const contents = spawnSync('tar.exe', ['-tf', zip], {
        encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
      });
      assert.ifError(contents.error);
      assert.equal(contents.status, 0, contents.stderr);
      const entries = new Set(contents.stdout.split(/\r?\n/).map(name => name.replace(/^\.\//, '')));
      assert(entries.has('ReplayModReality.exe'));
      assert(entries.has('resources/replaymod-core.exe'));
      assert(entries.has('resources/export-texture-win.exe'));
      if (arch === 'x64') assert(entries.has('resources/speech-runtime/python/python.exe'));
      console.log('Windows make produced one portable ZIP with the app and its runtime.');
    }
    if (process.argv.includes('--benchmark-csv')) {
      await require('./benchmark-packaged-csv.cjs').benchmarkPackagedCsv(packagedPath);
    }
  } finally {
    fs.rmSync(output, { recursive: true, force: true });
  }
}

check().catch(error => { console.error(error); process.exitCode = 1; });
