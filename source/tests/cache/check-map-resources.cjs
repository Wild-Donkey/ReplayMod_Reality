const assert = require('node:assert/strict');
const {once} = require('node:events');
const fs = require('node:fs');
const {createServer} = require('node:http');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
require('../load-typescript.cjs');
const {buildMapResourceFixture, seedMapResourceCache} = require('./native-map-fixture.cjs');

const {NativeMapResources} = require('../../apps/desktop/src/main/nativeMapResources.ts');
const url = name => 'https://api.maptiler.com/tiles/v3/' + name;
const transit = 'https://loom.cs.uni-freiburg.de/tiles/subway-lightrail/geo/12/3430/1673.mvt';
const atlas = 'https://djlorenz.github.io/astronomy/image_tiles/tiles2025/';
const atlasSamples = 'https://djlorenz.github.io/astronomy/binary_tiles/2025/';
function controlledNetwork() {
  const started = [], pending = new Map();
  return {
    started, pending,
    handle(address, response) {
      started.push(address);
      const request = {response, cancelled: false};
      pending.set(address, request);
      response.on('close', () => {if (!response.writableFinished) request.cancelled = true;});
    },
    complete(address, status = 200, body = Buffer.of(1, 2, 3)) {
      const {response} = pending.get(address);
      response.writeHead(status).end(body);
    },
  };
}

async function until(check, description) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(description);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(tmpdir(), 'replay-native-resources-'));
  let executable;
  let handler = (_address, response) => response.writeHead(500).end();
  const server = createServer((request, response) => {
    const value = new URL(request.url, 'http://127.0.0.1').searchParams.get('provider');
    handler(Buffer.from(value, 'hex').toString(), response, request);
  });
  let counter = 0;
  const newDisk = () => path.join(directory, `cache-${++counter}.sqlite3`);
  async function use(disk, network, check, limit = 1024 * 1024) {
    handler = network;
    const native = new NativeMapResources(executable, disk, limit);
    try { await check(native); } finally { await native.close(); }
  }
  const seed = (disk, entries) => seedMapResourceCache(executable, disk, entries);

  try {
    executable = buildMapResourceFixture(directory);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    process.env.REPLAYMOD_MAP_FIXTURE_PORT = String(server.address().port);

    const shared = controlledNetwork();
    const disk = newDisk();
    await use(disk, shared.handle, async native => {
      const first = new AbortController();
      const abandoned = new AbortController();
      const a = native.load(url('shared'), first.signal);
      const b = native.load(url('shared'));
      await until(() => shared.started.length === 1, 'The shared request did not start');
      first.abort();
      await assert.rejects(a, {name: 'AbortError'});
      assert.equal(shared.pending.get(url('shared')).cancelled, false);
      shared.complete(url('shared'));
      assert.deepEqual([...await b], [1, 2, 3]);
      assert.deepEqual([...await native.load(url('shared'))], [1, 2, 3]);
      assert.equal(shared.started.length, 1, 'A memory hit must not use the network');

      const pending = native.load(url('abandoned'), abandoned.signal);
      await until(() => shared.pending.has(url('abandoned')), 'The cancellable download did not start');
      abandoned.abort();
      await assert.rejects(pending, {name: 'AbortError'});
      await until(() => shared.pending.get(url('abandoned')).cancelled, 'The last consumer did not cancel HTTP');
      const retry = native.load(url('abandoned'));
      await until(() => shared.started.filter(address => address === url('abandoned')).length === 2, 'Retry did not start');
      shared.complete(url('abandoned'));
      await retry;

      const reads = disk.reads;
      for (const address of ['https://example.com/tile', transit + '?override=1',
        transit.replace('/3430/', '/4096/'), transit.replace('/12/', '/5/'), transit.replace('/12/', '/18/'),
        transit.replace('/geo/', '/octi/'), transit.replace('subway-lightrail', 'rail'),
        transit.replace('.de/', '.de.example.com/'), atlas + '../unrelated.png',
        atlas + 'black.png?redirect=1']) await assert.rejects(native.load(address), /不支持/);
      assert.equal(disk.reads, reads, 'URL validation must precede disk access');
    });
    await use(disk, () => assert.fail('A saved tile must not download again'), async native => {
      assert.deepEqual([...await native.load(url('shared'))], [1, 2, 3]);
    });
    const bounded = newDisk();
    seed(bounded, Array.from({length:513}, (_, index) => [url('bounded-' + index), Date.now(), '1']));
    await use(bounded, () => assert.fail('Cached entries must be read by the native backend'), async native => {
      for (let index = 0; index < 513; index++) assert.equal((await native.load(url('bounded-' + index)))[0], 49);
      await native.load(url('bounded-512'));
      await native.load(url('bounded-0'));
    });

    const levels = newDisk();
    const inside = url('7/64/63.pbf');
    const outside = url('8/128/127.pbf');
    await use(levels, (_address, response) => response.end(Buffer.alloc(600, 4)), async native => {
      await native.load(inside);
      await native.load(outside);
    });
    const evictions = [];
    await use(levels, (address, response) => {evictions.push(address); response.end(Buffer.of(9));}, async native => {
      assert.equal((await native.load(inside))[0], 4, 'The global tier survived the zero ordinary quota');
      assert.equal((await native.load(outside))[0], 9, 'The ordinary tier was evicted by the native cache');
      assert.deepEqual(evictions, [outside]);
    }, 0);

    const queued = controlledNetwork();
    await use(newDisk(), queued.handle, async native => {
      const slots = Array.from({length: 8}, (_, index) => native.load(url('base-' + index)));
      await until(() => queued.started.length === 8, 'The eight basemap slots did not start');
      const controller = new AbortController();
      const obsolete = native.load(url('obsolete'), controller.signal);
      const metadata = native.load(url('tiles.json'));
      const rails = [3430, 3431, 3432, 3433].map(x => native.load(transit.replace('/3430/', '/' + x + '/')));
      const replies = Promise.allSettled([...slots, obsolete, metadata, ...rails]);
      await until(() => queued.started.length === 12, 'The basemap and transit lanes did not run independently');
      assert(!queued.started.includes(url('tiles.json')));
      controller.abort();
      queued.complete(url('base-0'));
      await until(() => queued.pending.has(url('tiles.json')), 'Metadata did not take the newly available slot');
      assert(!queued.started.includes(url('obsolete')));
      for (const [address, {response}] of queued.pending) if (!response.writableEnded) queued.complete(address);
      const outcomes = await replies;
      assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 13);
    });

    const staleDisk = newDisk();
    const stale = Array.from({length: 5}, (_, index) => url('stale-' + index));
    seed(staleDisk, stale.map(address => [address, Date.now() - 8 * 86400_000, '8']));
    const refresh = controlledNetwork();
    await use(staleDisk, refresh.handle, async native => {
      const values = await Promise.all(stale.map(address => native.load(address)));
      assert(values.every(tile => tile[0] === 56), 'Stale tiles must return before refresh completes');
      await until(() => refresh.started.length === 2, 'Background refresh did not use two slots');
      const visible = native.load(url('visible'));
      await until(() => refresh.pending.has(url('visible')), 'Stale tiles blocked an ordinary request');
      refresh.complete(url('visible'));
      assert.deepEqual([...await visible], [1, 2, 3]);
      for (const address of stale) {
        await until(() => refresh.pending.has(address), 'Queued stale tile did not refresh');
        refresh.complete(address, 503);
      }
      await delay(75);
      assert.deepEqual([...await native.load(stale[0])], [56]);
      assert.equal(refresh.started.filter(address => address === stale[0]).length, 1);
    });
    let transitLoads = 0;
    const mapDisk = newDisk();
    await use(mapDisk, (address, response, request) => {
      if (address === transit) {
        transitLoads++;
        response.writeHead(404).end();
      } else if (address === atlas + 'tile_6_12_34.png') response.writeHead(404).end();
      else if (address === atlas + 'black.png') response.end(Buffer.of(5, 6));
      else if (address === atlas + 'tile_6_12_35.png') {
        response.writeHead(302, {Location: '/?provider=' + Buffer.from(atlas + 'black.png').toString('hex')}).end();
      } else if (address === atlasSamples + 'binary_tile_72_28.dat.gz') response.end(Buffer.of(42));
      else assert.fail('Unexpected fixture request ' + address);
    }, async native => {
      assert.equal((await native.load(transit)).length, 0);
      assert.equal((await native.load(transit)).length, 0);
      assert.equal(transitLoads, 1);
      assert.deepEqual([...await native.load(atlas + 'tile_6_12_34.png')], [5, 6]);
      await assert.rejects(native.load(atlas + 'tile_6_12_35.png'), /302/);
      assert.deepEqual([...await native.load(atlasSamples + 'binary_tile_72_28.dat.gz')], [42]);
      await assert.rejects(native.load(atlasSamples + 'binary_tile_73_28.dat.gz'), /不支持/);
    });

    const catalogs = newDisk();
    const airportNames = 'https://query.wikidata.org/sparql?query=';
    const airportList = 'https://davidmegginson.github.io/ourairports-data/airports.csv';
    let nameRequests = 0, listRequests = 0;
    await use(catalogs, (address, response, request) => {
      if (address === airportList) {
        listRequests++;
        if (listRequests === 2) response.writeHead(503).end();
        else response.end('id,name\n1,Airport');
      } else {
        assert(address.startsWith(airportNames));
        assert(decodeURIComponent(address).includes('"ZBAA"'));
        assert.equal(request.headers.accept, 'text/csv');
        assert.equal(request.headers['user-agent'], 'replaymod-reality');
        nameRequests++;
        response.end('hans,zh,hant\n北京首都,,首都');
      }
    }, async native => {
      await assert.rejects(native.load(airportNames + 'test'), /不支持/);
      await assert.rejects(native.airportName('ZBAA"'), /ICAO/);
      assert.equal(await native.airportName('zbaa'), '北京首都');
      assert.equal(await native.airportName('ZBAA'), '北京首都');
      assert.equal(nameRequests, 1, 'The backend should cache the parsed name');
      const airports = await native.airports();
      assert.equal(airports.data, 'id,name\n1,Airport');
      assert.deepEqual(await native.airports(), airports);
      assert.deepEqual(await native.airports(true), airports, 'A forced refresh can fall back to the existing catalog');
      assert.equal(listRequests, 2);
    });
    await use(catalogs, () => assert.fail('Restart should reuse the catalog and name from native storage'), async native => {
      assert.equal((await native.airports()).data, 'id,name\n1,Airport');
      assert.equal(await native.airportName('ZBAA'), '北京首都');
    });

    console.log('Native map resource service passed sharing, cancellation, prioritization, stale refresh, native disk retention and eviction.');
  } finally {
    delete process.env.REPLAYMOD_MAP_FIXTURE_PORT;
    server.closeAllConnections();
    server.close();
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

main().catch(error => {console.error(error); process.exitCode = 1;});
