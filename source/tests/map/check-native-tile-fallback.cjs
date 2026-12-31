const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {mkdtempSync, rmSync} = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {DatabaseSync} = require('node:sqlite');
const {setTimeout: delay} = require('node:timers/promises');
const {PNG} = require('pngjs');

// Run on macOS after building interactive-map-mac. A red cached tile must
// reach the actual frame while the server is holding back the green tile.
const executable = path.resolve(__dirname, '../../native/build/interactive-map-mac');
const size = 64;
const scale = process.argv.includes('--retina') ? 2 : 1;
const physicalSize = size * scale;
const frameBytes = physicalSize * physicalSize * 4;
const center = (physicalSize * (physicalSize / 2) + physicalSize / 2) * 4;
const tile = (red, green, blue) => {
  const image = new PNG({width: 256, height: 256});
  image.data.fill(Buffer.of(red, green, blue, 255));
  return PNG.sync.write(image);
};
const coarse = tile(255, 0, 0), exact = tile(0, 255, 0), unexpected = tile(0, 0, 255);
const requested = new Set();
const requestedPaths = [];
const priorities = new Map();
const pending = new Set();
let releaseExact = false;
const send = (response, bytes) => response.writeHead(200, {
  'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600',
}).end(bytes);
const server = createServer((request, response) => {
  if (request.url === '/tilejson.json') {
    response.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600'});
    response.end(JSON.stringify({tilejson: '3.0.0', tiles: [template()], minzoom: 0, maxzoom: 14}));
    return;
  }
  const zoom = Number(request.url.split('/')[1]);
  requested.add(zoom);
  requestedPaths.push(request.url);
  priorities.set(request.url, request.headers.priority);
  if (zoom !== 6 || releaseExact) {
    send(response, zoom === 4 ? coarse : zoom === 6 ? exact : unexpected);
  } else {
    pending.add(response);
    response.once('close', () => pending.delete(response));
  }
});
const template = () => `http://127.0.0.1:${server.address().port}/{z}/{x}/{y}{ratio}.png`;
const fixtureStyle = () => ({
  version: 8,
  sources: {fixture: {type: 'raster', tileSize: 512, url: `http://127.0.0.1:${server.address().port}/tilejson.json`}},
  layers: [{id: 'background', type: 'background', paint: {'background-color': '#000000'}},
    {id: 'fixture', type: 'raster', source: 'fixture', paint: {'raster-fade-duration': 0}}],
});

async function withMap(cachePath, check) {
  const child = spawn(executable, ['--interactive-map', String(size), String(size), String(scale)], {
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
    env: {...process.env, REPLAYMOD_NATIVE_MAP_CACHE: cachePath},
    timeout: 15000,
  });
  const closed = once(child, 'close');
  const frames = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const pixels = child.stdio[3][Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  child.stdin.write(`${JSON.stringify(fixtureStyle())}\n`);

  const waitForPixel = async (zoom, color) => {
    const deadline = Date.now() + 5000;
    do {
      child.stdin.write('poll\n');
      const line = await frames.next();
      assert(!line.done, 'Native renderer exited before delivering the expected frame');
      const {frame, camera} = JSON.parse(line.value);
      if (frame !== null) {
        while (buffered.length < frameBytes) {
          const chunk = await pixels.next();
          assert(!chunk.done, 'Missing frame pixels');
          buffered = Buffer.concat([buffered, chunk.value]);
        }
        const pixel = buffered.subarray(center, center + 3);
        buffered = buffered.subarray(frameBytes);
        if (camera[2] === zoom && pixel.equals(color) && (zoom !== 6 || requested.has(6))) return;
      }
      await delay(25);
    } while (Date.now() < deadline);
    assert.fail(`Missing pixel ${[...color]} at zoom ${zoom}. Requested zooms: ${[...requested]}`);
  };
  try {
    await check((zoom, longitude = 2) => child.stdin.write(`camera ${longitude} 2 ${zoom} 0 0\n`), waitForPixel);
  } finally {
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, 'Native renderer failed');
  }
}

async function run() {
  const directory = mkdtempSync(path.join(tmpdir(), 'replaymod-tile-fallback-'));
  const cache = path.join(directory, 'map.sqlite3');
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await withMap(cache, async (move, waitForPixel) => {
      move(6);
      await waitForPixel(6, Buffer.of(0, 0, 0));
      assert.deepEqual([...requested], [6], 'A cold cache must not trigger lower-zoom downloads');
    });
    requested.clear();
    await withMap(cache, async (move, waitForPixel) => {
      move(4);
      await waitForPixel(4, Buffer.of(255, 0, 0));
      assert.deepEqual([...requested], [4]);
      move(6);
      await waitForPixel(6, Buffer.of(255, 0, 0));
      assert.deepEqual([...requested], [4, 6], 'The in-memory fallback must not trigger lower-zoom downloads');
    });
    // Put more data into the ordinary cache than its 50 MB limit. When the
    // next real tile lands, MapLibre must evict ordinary tiles and keep z4.
    const database = new DatabaseSync(cache);
    try {
      assert.equal(database.prepare(`SELECT min(z) AS zoom FROM tiles
        JOIN region_tiles ON tiles.id = region_tiles.tile_id`).get().zoom, 4);
      database.exec(`SAVEPOINT exceed_estimate;
        UPDATE replaymod_tile_retention SET retained_bytes = 546000000;
        INSERT INTO tiles (url_template, pixel_ratio, z, x, y, data, accessed)
        VALUES ('fixture-over-estimate', 1, 3, 0, 0, zeroblob(100), 1),
               ('fixture-over-estimate', 1, 7, 0, 0, zeroblob(100), 1),
               ('fixture-over-estimate', 1, 8, 0, 0, zeroblob(100), 1);
        UPDATE tiles SET data = zeroblob(length(data) + 1) WHERE z = 4;`);
      const protectedZooms = database.prepare(`SELECT z FROM tiles JOIN region_tiles ON tiles.id = region_tiles.tile_id
        WHERE url_template = 'fixture-over-estimate' ORDER BY z`).all().map(({z}) => z);
      assert.deepEqual(protectedZooms, [3, 7], 'Only the zoom level determines which tiles are protected');
      assert(database.prepare('SELECT retained_bytes FROM replaymod_tile_retention').get().retained_bytes > 546000200);
      database.exec('ROLLBACK TO exceed_estimate; RELEASE exceed_estimate');
      database.exec('UPDATE tiles SET accessed = 0');
      const fill = database.prepare(`INSERT INTO tiles (url_template, pixel_ratio, z, x, y, data, accessed)
        VALUES ('fixture-pressure', 1, 8, ?, 0, zeroblob(8000000), 1)`);
      for (let index = 0; index < 7; ++index) fill.run(index);
      // Simulate tiles that an installation with the old cap left unprotected.
      database.exec(`DELETE FROM region_tiles WHERE region_id IN (SELECT region_id FROM replaymod_tile_retention);
        CREATE TRIGGER replaymod_bound_retained_tile_refresh BEFORE UPDATE OF data ON tiles
        WHEN 0 BEGIN SELECT 1; END;`);
    } finally { database.close(); }
    requested.clear();
    await withMap(cache, async (move, waitForPixel) => {
      move(6);
      await waitForPixel(6, Buffer.of(255, 0, 0));
      assert.deepEqual([...requested], [6], 'The disk-cached fallback must not trigger lower-zoom downloads');
      releaseExact = true;
      for (const response of pending) send(response, exact);
      await waitForPixel(6, Buffer.of(0, 255, 0));
    });
    const saved = new DatabaseSync(cache, {readOnly: true});
    try {
      const {count} = saved.prepare("SELECT count(*) AS count FROM tiles WHERE url_template = 'fixture-pressure'").get();
      assert(count < 7, 'MapLibre should evict ordinary high-resolution tiles');
      const {bytes} = saved.prepare(`SELECT coalesce(sum(length(data)), 0) AS bytes FROM tiles
        JOIN region_tiles ON tiles.id = region_tiles.tile_id WHERE z = 4`).get();
      assert(bytes > 0, 'Low-resolution tiles must survive ambient eviction');
      const retained = saved.prepare('SELECT retained_bytes FROM replaymod_tile_retention').get().retained_bytes;
      const total = saved.prepare(`SELECT sum(length(data)) AS bytes FROM tiles
        JOIN region_tiles ON tiles.id = region_tiles.tile_id`).get().bytes;
      assert.equal(retained, total, 'The protected byte count must match the stored tiles');
    } finally { saved.close(); }
    console.log('Native map reused cached parent tiles in memory and on disk, then replaced them with the exact tiles.');

    requestedPaths.length = 0;
    const ring = ['/4/7/6', '/4/8/6', '/4/9/6', '/4/7/7', '/4/9/7', '/4/7/8', '/4/8/8', '/4/9/8']
      .map(tilePath => tilePath + (scale === 2 ? '@2x.png' : '.png'));
    await withMap(cache, async (move, waitForPixel) => {
      move(5, 2);
      await waitForPixel(5, Buffer.of(0, 0, 255));
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && requestedPaths.filter(url => url.startsWith('/4/')).length < ring.length)
        await delay(25);
      assert.deepEqual(new Set(requestedPaths.filter(url => url.startsWith('/4/'))), new Set(ring));
      assert(ring.every(url => priorities.get(url) === 'u=7, i'), 'Every prefetched tile must use low HTTP priority');
      requestedPaths.length = 0;
      move(5, 2);
      await delay(500);
      assert.equal(requestedPaths.length, 0, 'The same ring must not be downloaded again');
      move(5, -100);
      move(5, 2);
      await delay(500);
      assert.equal(requestedPaths.filter(url => url.startsWith('/4/')).length, 0,
        'A superseded viewport must not send its queued prefetch');
    });
    requestedPaths.length = 0;
    await withMap(cache, async (move, waitForPixel) => {
      move(4, 30);
      await waitForPixel(4, Buffer.of(255, 0, 0));
      assert.equal(requestedPaths.length, 0, 'The native renderer must display a prefetched neighbor directly from disk');
    });
    console.log('Offscreen parents were prefetched at low priority and reused by the native renderer.');
  } finally {
    server.closeAllConnections();
    server.close();
    rmSync(directory, {recursive: true, force: true});
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
