const {execFile, execFileSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const {mkdtempSync, rmSync, rmdirSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {createServer} = require('node:http');
const path = require('node:path');
const {promisify} = require('node:util');
const {crc32, deflateSync} = require('node:zlib');

if (process.platform !== 'win32') throw new Error('This probe verifies Windows DXGI texture sharing.');
const sdk = require('./build-export-texture.cjs').configureMapSdk();
if (!sdk) throw new Error('Set REPLAYMOD_MAPLIBRE_NATIVE_SDK to the extracted MapLibre Native C SDK.');
const native = path.resolve(__dirname, '../../native');
const scratch = mkdtempSync(path.join(tmpdir(), 'replay-map-probe-'));
const executable = path.join(scratch, 'replay-map-renderer-probe.exe');

function terrainTile() {
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const bytes = Buffer.alloc(body.length + 8);
    bytes.writeUInt32BE(data.length);
    body.copy(bytes, 4);
    bytes.writeUInt32BE(crc32(body), body.length + 4);
    return bytes;
  };
  const size = 512;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 2;
  // Mapbox Terrain RGB (1, 173, 176) decodes to 1000 metres.
  const pixels = Buffer.concat(Array.from({length: size}, () => Buffer.concat([Buffer.of(0), Buffer.alloc(size * 3, Buffer.of(1, 173, 176))])));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
}

const tile = terrainTile();
let tileRequests = 0;
const fixtureDatabase = path.join(scratch, `cache-check-${randomUUID()}.sqlite3`);
const server = createServer((_request, response) => {
  tileRequests++;
  response.writeHead(200, {'content-type': 'image/png', 'cache-control': 'public, max-age=3600'}).end(tile);
});
server.listen(0, '127.0.0.1', async () => {
  try {
    execFileSync(process.env.CXX || 'g++.exe', ['-std=c++17', '-O2', '-static', '-I', path.resolve(sdk, 'include'),
      path.join(native, 'map-renderer-probe-win.cpp'), path.resolve(sdk, 'lib/maplibre-native-c.lib'), '-ld3d11', '-lwinhttp', '-o', executable],
    {stdio: 'inherit', windowsHide: true});
    const run = () => promisify(execFile)(executable, [`http://127.0.0.1:${server.address().port}/{z}/{x}/{y}.png`], {
      env: {...process.env, PATH: `${path.resolve(sdk, 'bin')}${path.delimiter}${process.env.PATH ?? ''}`,
        REPLAYMOD_NATIVE_MAP_CACHE: fixtureDatabase}, windowsHide: true, timeout: 60000,
    });
    const first = await run();
    if (!tileRequests) throw new Error('Native cache check did not fetch the fixture tile');
    const requestsAfterFirst = tileRequests;
    const second = await run();
    if (tileRequests !== requestsAfterFirst) throw new Error('A second native process downloaded the same fresh DEM tile');
    process.stdout.write(first.stdout);
    process.stdout.write('Two native processes rendered the DEM with one network fetch.\n');
    process.stderr.write(first.stderr + second.stderr);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    server.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(fixtureDatabase + suffix, {force: true});
    rmSync(executable, {force: true});
    rmdirSync(scratch);
  }
});
