const path = require('node:path');
const {execFileSync} = require('node:child_process');

function buildMapResourceFixture(directory) {
  const windows = process.platform === 'win32';
  const executable = path.join(directory, 'map-resource-fixture' + (windows ? '.exe' : ''));
  execFileSync(process.env.CXX || (windows ? 'g++.exe' : 'c++'), [
    '-std=c++17', '-O1', ...(windows ? ['-static'] : ['-pthread']),
    path.join(__dirname, 'map-resource-fixture.cpp'), path.join(__dirname, '../../native/core/map_resource_service.cpp'),
    ...(windows ? ['-lwinhttp'] : ['-lcurl', '-lsqlite3']), '-o', executable,
  ], {stdio: 'inherit', windowsHide: true});
  return executable;
}

function seedMapResourceCache(executable, filename, entries) {
  const rows = entries.map(([url, time, data]) => `${url}\n${time}\n${Buffer.from(data).toString('hex')}\n`).join('');
  execFileSync(executable, ['--seed-cache'], {input: filename + '\n' + rows});
}
module.exports = {buildMapResourceFixture, seedMapResourceCache};
