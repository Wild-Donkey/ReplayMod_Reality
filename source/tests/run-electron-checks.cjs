const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

for (const test of process.argv.slice(2)) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-electron-check-'));
  try {
    // Chromium keeps profile files open until Electron exits on Windows.
    const result = spawnSync(electron, [
      path.resolve(__dirname, test),
      `--user-data-dir=${profile}`,
    ], {stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status !== 0) {
      process.exitCode = result.status ?? 1;
      break;
    }
  } finally {
    fs.rmSync(profile, {recursive: true, force: true, maxRetries: 5});
  }
}
