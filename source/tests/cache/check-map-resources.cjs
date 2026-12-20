const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const {createHash} = require('node:crypto');
const {performance} = require('node:perf_hooks');
const ts = require('typescript');
const assert = require('node:assert/strict');

function load(file) {
  const module = {exports: {}};
  const code = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
  }).outputText;
  vm.runInNewContext(code, {
    exports: module.exports, URL, Uint8Array, AbortController, AbortSignal, Buffer, console,
    require: name => {
      if (name.endsWith('.wasm?url&inline')) {
        return 'data:application/wasm;base64,' + fs.readFileSync(require.resolve(name.split('?')[0]), 'base64');
      }
      return name.startsWith('.') ? load(path.resolve(path.dirname(file), name + '.ts')) : require(name);
    },
  });
  return module.exports;
}
const {MapResources} = load(path.resolve('apps/desktop/src/main/mapResources.ts'));
const {ResourceCache} = load(path.resolve('apps/desktop/src/main/storage/resourceCache.ts'));
const url = name => 'https://api.maptiler.com/tiles/v3/' + name;
const transit = 'https://loom.cs.uni-freiburg.de/tiles/subway-lightrail/geo/12/3430/1673.mvt';
const key = url => createHash('sha256').update(url).digest('hex');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {resolve = yes; reject = no;});
  return {promise, resolve, reject};
};
function memoryDisk() {
  const values = new Map();
  return {
    values, reads: 0, writes: 0,
    async readMapTile(key) {this.reads++; return values.get(key) ?? null;},
    async write(_namespace, key, value) {this.writes++; values.set(key, value); return true;},
  };
}
function controlledNetwork() {
  const started = [];
  const pending = new Map();
  return {
    started, pending,
    fetch(url, {signal}) {
      started.push(url);
      const request = deferred();
      pending.set(url, {...request, signal});
      signal.addEventListener('abort', () => request.reject(signal.reason), {once: true});
      return request.promise;
    },
    complete(url) {pending.get(url).resolve(new Response(new Uint8Array([1, 2, 3])));},
  };
}

async function checkSharing() {
  const cache = memoryDisk(), network = controlledNetwork();
  const resources = new MapResources(cache, network.fetch);
  const first = new AbortController();
  const a = resources.load(url('shared'), false, first.signal);
  const b = resources.load(url('shared'));
  await tick();
  assert.equal(cache.reads, 1);
  assert.equal(network.started.length, 1);
  first.abort();
  await assert.rejects(a, {name: 'AbortError'});
  assert.equal(network.pending.get(url('shared')).signal.aborted, false, 'Other map carriers still need this tile');
  network.complete(url('shared'));
  assert.deepEqual([...await b], [1, 2, 3]);
  await resources.load(url('shared'));
  assert.equal(cache.reads, 1, 'Repeat requests use memory without another disk lookup');
  assert.equal(network.started.length, 1);

  const abandoned = new AbortController();
  const pending = resources.load(url('abandoned'), false, abandoned.signal);
  await tick();
  abandoned.abort();
  await assert.rejects(pending, {name: 'AbortError'});
  assert(network.pending.get(url('abandoned')).signal.aborted, 'Last consumer aborts the download');
  const retry = resources.load(url('abandoned'));
  await tick();
  network.complete(url('abandoned'));
  await retry;

  const before = cache.reads;
  await assert.rejects(resources.load('https://example.com/tile'));
  await assert.rejects(resources.load(transit, true));
  assert.equal(cache.reads, before, 'URL validation precedes cache access');
}

async function checkAstronomyAtlas() {
  const directory = 'https://djlorenz.github.io/astronomy/image_tiles/tiles2025/';
  const missing = directory + 'tile_6_12_34.png', black = directory + 'black.png';
  const cache = memoryDisk(), downloaded = [];
  const resources = new MapResources(cache, async (address, options) => {
    downloaded.push(address);
    assert.equal(options.redirect, 'error');
    return address === black ? new Response(Uint8Array.of(5, 6)) : new Response(null, {status:404});
  });
  assert.deepEqual([...await resources.load(missing)], [5, 6]);
  assert.deepEqual(downloaded, [missing, black]);
  const offline = new MapResources(cache, async () => {throw new Error('network is offline');});
  assert.deepEqual([...await offline.load(missing)], [5, 6]);
  await assert.rejects(offline.load(missing + '?redirect=1'), /不支持/);
  await assert.rejects(offline.load(directory + '../unrelated.png'), /不支持/);
  await assert.rejects(offline.load(missing, true), /不支持/);
}

async function checkQueues() {
  const network = controlledNetwork();
  const resources = new MapResources(memoryDisk(), network.fetch);
  const controllers = Array.from({length: 12}, () => new AbortController());
  const base = controllers.slice(0, 8).map((controller, index) => resources.load(url('base-' + index), false, controller.signal));
  const queuedController = new AbortController();
  const queued = resources.load(url('obsolete'), false, queuedController.signal);
  const metadata = resources.load(url('tiles.json'));
  const rails = controllers.slice(8).map((controller, index) => resources.load(transit.replace('/3430/', '/' + (3430 + index) + '/'), false, controller.signal));
  const outcomes = Promise.allSettled([...base, queued, metadata, ...rails]);
  await tick();
  assert.equal(network.started.length, 12, 'Slow transit downloads do not consume the eight basemap slots');
  assert(!network.started.includes(url('obsolete')));
  assert(!network.started.includes(url('tiles.json')));
  queuedController.abort();
  network.complete(url('base-0'));
  await tick();
  assert.equal(network.started.at(-1), url('tiles.json'), 'Metadata starts ahead of queued tiles');
  assert(!network.started.includes(url('obsolete')), 'Aborted queued requests never use the network');
  network.complete(url('tiles.json'));
  controllers.forEach(controller => controller.abort());
  await outcomes;
  assert.equal(network.started.length, 13);
}

async function checkRefreshAndPersistence() {
  const cache = memoryDisk(), network = controlledNetwork();
  const saved = {at: Date.now() - 8 * 86400_000, data: new Uint8Array([8])};
  cache.values.set(key(url('old')), saved);
  const resources = new MapResources(cache, network.fetch);
  assert.deepEqual([...await resources.load(url('old'))], [8], 'Expired disk tiles display immediately');
  assert.equal(network.started.length, 1);
  assert.deepEqual([...await resources.load(url('old'))], [8]);
  assert.equal(network.started.length, 1, 'Only one background refresh is allowed');
  network.pending.get(url('old')).reject(new Error('offline'));
  await tick();
  assert.deepEqual([...await resources.load(url('old'))], [8]);
  assert.equal(network.started.length, 1, 'Failed refreshes have a cooldown');

  const batchNetwork = controlledNetwork();
  const batch = new MapResources(cache, batchNetwork.fetch);
  await batch.load(url('old'), true);
  assert.equal(batchNetwork.started.length, 0, 'Terrain batch input retains indefinite disk reuse');

  const write = deferred();
  const slowDisk = {...memoryDisk(), write: () => write.promise};
  const immediate = new MapResources(slowDisk, async () => new Response(new Uint8Array([7])));
  const downloaded = await Promise.race([
    immediate.load(url('new')),
    new Promise((_, reject) => setTimeout(() => reject(Error('Rendering waited for disk write')), 1000)),
  ]);
  assert.equal(downloaded[0], 7);
  write.resolve(true);

  let downloads = 0;
  const empty = new MapResources(memoryDisk(), async () => {downloads++; return new Response(null, {status: 404});});
  assert.equal((await empty.load(transit)).length, 0);
  assert.equal((await empty.load(transit)).length, 0);
  assert.equal(downloads, 1, 'Missing transit tiles are cached');

  const evictionCache = memoryDisk();
  const bounded = new MapResources(evictionCache, async () => new Response(new Uint8Array([1])));
  for (let index = 0; index < 513; index++) await bounded.load(url('bounded-' + index));
  const reads = evictionCache.reads;
  await bounded.load(url('bounded-0'));
  assert.equal(evictionCache.reads, reads + 1, 'Memory entry count is bounded and evicted tiles remain on disk');
}

async function checkRefreshIsolation() {
  const cache = memoryDisk(), network = controlledNetwork();
  const resources = new MapResources(cache, network.fetch);
  const stale = Array.from({length: 8}, (_, index) => url('stale-' + index));
  for (const address of stale) {
    cache.values.set(key(address), {at: Date.now() - 8 * 86400_000, data: new Uint8Array([8])});
  }
  await Promise.all(stale.map(address => resources.load(address)));
  assert.equal(network.started.length, 2, 'Background refresh uses two slots');
  const fresh = url('visible-tile');
  const visible = resources.load(fresh);
  await tick();
  assert(network.started.includes(fresh), 'A missing visible tile starts while stale refreshes are stalled');
  network.complete(fresh);
  assert.deepEqual([...await visible], [1, 2, 3]);
  for (const address of stale) {
    network.complete(address);
    await tick();
  }
}

async function checkSlowDownloadTiming() {
  const timings = [];
  const resources = new MapResources(memoryDisk(), async () => {
    await new Promise(resolve => setTimeout(resolve, 1050));
    return new Response(new Uint8Array([7]));
  }, timing => timings.push(timing));
  await resources.load(url('visible.mvt?key=private'));
  assert.equal(timings.length, 1);
  const [timing] = timings;
  assert.equal(timing.resource, 'api.maptiler.com/tiles/v3/visible.mvt');
  assert.equal(timing.queue, 'basemap');
  assert.equal(timing.outcome, 'completed');
  assert.equal(timing.status, 200);
  assert(timing.headersMs >= 1000 && timing.totalMs >= 1000);
}

async function checkDiskIndexIsolation() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-map-index-'));
  const migration = deferred();
  let disk;
  try {
    const address = url('already-cached');
    const writer = new ResourceCache(directory, 1024 * 1024, async () => {});
    await writer.write('maps', key(address), {at: Date.now(), data: new Uint8Array([5])});
    await writer.drain();
    disk = new ResourceCache(directory, 1024 * 1024, () => migration.promise);
    const resources = new MapResources(disk, async () => {throw Error('Cached tile must be read from disk');});
    const tile = await Promise.race([
      resources.load(address),
      new Promise((_, reject) => {const timeout = setTimeout(() => reject(Error('Tile waited for indexing')), 1000); timeout.unref();}),
    ]);
    assert.deepEqual([...tile], [5]);
  } finally {
    migration.resolve();
    await disk?.drain();
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

async function checkFlightTerrainFile() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-flight-terrain-'));
  try {
    const disk = new ResourceCache(directory, 1024, async () => {});
    const address = 'https://api.maptiler.com/tiles/terrain-rgb-v2/12/1/2.png';
    const {PNG} = require('pngjs');
    const pixels = Buffer.from([
      1, 134, 160, 255, 1, 134, 161, 255, 1, 134, 162, 255, 1, 134, 163, 255,
    ]);
    const bytes = PNG.sync.write({width: 2, height: 2, data: pixels});
    const expected = Buffer.concat([Buffer.from('RMRRGBA1'), Buffer.of(0, 2, 0, 2), pixels]);
    let downloads = 0;
    const resources = new MapResources(disk, async () => {
      downloads++;
      return new Response(bytes);
    });
    const signal = new AbortController().signal;
    const filename = await resources.useFlightTerrainTile(address, signal, async file => {
      assert.deepEqual(fs.readFileSync(file), expected, 'PNG uses the shared RGBA format');
      return file;
    });
    assert.equal(await disk.read('maps', key(address)), null, 'Raw tiles have no duplicate V8 cache entry');
    await resources.useFlightTerrainTile(address, signal, async file => {
      assert.equal(file, filename);
      await disk.setLimit(0);
      assert(fs.existsSync(file), 'LRU cannot remove a file while the native consumer has it pinned');
    });
    assert.equal(downloads, 1);
    assert(!fs.existsSync(filename), 'The cache enforces its limit when the native consumer releases the file');
    await assert.rejects(resources.useFlightTerrainTile(url('not-dem'), signal, async () => {}), /地形瓦片地址/);
    assert.equal(downloads, 1);

    const webpAddress = address.replace('.png', '.webp');
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4TBUAAAAvAUAAAB8whhPw0f/5jyUi7EJE/yMA', 'base64');
    await disk.setLimit(1024);
    const rawFile = await disk.useRawFile('maps', 'flight-dem-' + key(webpAddress),
      async () => webp, async file => file);
    const webpResources = new MapResources(disk, async () => {
      downloads++;
      return new Response(webp);
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await webpResources.useFlightTerrainTile(webpAddress, signal, async file => {
        assert.notEqual(file, rawFile);
        assert.deepEqual(fs.readFileSync(file), expected, 'WebP uses the same RGBA format as PNG');
      });
    }
    assert.equal(downloads, 2, 'The converted WebP is cached for later runs');
  } finally {
    fs.rmSync(directory, {recursive:true,force:true});
  }
}

async function benchmarkReuse() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-map-resource-bench-'));
  try {
    const disk = new ResourceCache(directory, 16 * 1024 * 1024, async () => {});
    const urls = Array.from({length: 128}, (_, index) => url('bench-' + index));
    for (const address of urls) await disk.write('maps', key(address), {at: Date.now(), data: new Uint8Array(64 * 1024)});
    let reads = 0;
    const resources = new MapResources({
      readMapTile: tile => {reads++; return disk.readMapTile(tile);},
      write: (...args) => disk.write(...args),
    }, async () => {throw Error('Warm cache must not download');});
    await Promise.all(urls.map(address => resources.load(address)));
    const repeated = [...urls, ...urls, ...urls];
    const before = performance.now();
    await Promise.all(repeated.map(address => disk.readMapTile(key(address))));
    const diskMs = performance.now() - before;
    const warm = performance.now();
    await Promise.all(repeated.map(address => resources.load(address)));
    const memoryMs = performance.now() - warm;
    assert.equal(reads, urls.length);
    console.log('Warm tile reuse benchmark (384 requests, 64 KiB each):', {diskMs: +diskMs.toFixed(1), memoryMs: +memoryMs.toFixed(1), repeatedDiskReads: 0});
    await disk.drain();
  } finally {fs.rmSync(directory, {recursive: true, force: true});}
}

(async () => {
  await checkSharing();
  await checkAstronomyAtlas();
  await checkQueues();
  await checkRefreshAndPersistence();
  await checkRefreshIsolation();
  await checkSlowDownloadTiming();
  await checkDiskIndexIsolation();
  await checkFlightTerrainFile();
  await benchmarkReuse();
  console.log('Map resources passed: memory reuse, shared consumers, active/queued cancellation, provider isolation, stale refresh, nonblocking writes and bounded LRU.');
})().catch(error => {console.error(error); process.exitCode = 1;});
