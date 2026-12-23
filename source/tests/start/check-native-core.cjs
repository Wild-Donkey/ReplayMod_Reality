const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { on } = require('node:events');
const { Worker } = require('node:worker_threads');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildCore } = require('../../scripts/native/build-core.cjs');
const { buildMapResourceFixture, seedMapResourceCache } = require('../cache/native-map-fixture.cjs');

require('../load-typescript.cjs');
const { processNativeTrajectoryColumns } = require('../../apps/desktop/src/main/nativeTrajectoryColumns.ts');
const { frameMetricQuery } = require('../../apps/desktop/src/shared/timelineMetrics.ts');
const { NativeTimelineMetrics } = require('../../apps/desktop/src/main/nativeTimelineMetrics.ts');
const { NativeDatasets, encodeFlightGroundSnapshot } = require('../../apps/desktop/src/main/nativeDatasets.ts');
const { detectNativeFlights } = require('../../apps/desktop/src/main/nativeFlightDetection.ts');
const { unpackFlightSummary } = require('../../apps/desktop/src/shared/flightDetection.ts');
const { fitNativeTrajectory } = require('../../apps/desktop/src/main/nativeTrajectoryFit.ts');
const { NativeFootprintLod } = require('../../apps/desktop/src/main/nativeFootprintLod.ts');
const { FootprintLodQueue } = require('../../apps/desktop/src/renderer/features/map/FootprintLodQueue.ts');
const { excludeFootprintIntervals } = require('../../apps/desktop/src/renderer/shared/geography.ts');
const { packMotionGpsResult, unpackMotionGpsResult } = require('../../apps/desktop/src/shared/motionGpsWire.ts');

function checkMissingCompiler() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-native-toolchain-'));
  try {
    const script = path.resolve(__dirname, '../../scripts/native/build-core.cjs');
    const output = path.join(directory, 'core.exe');
    const check = `
      const assert = require('node:assert/strict');
      const { buildCore } = require(${JSON.stringify(script)});
      assert.throws(() => buildCore(false, ${JSON.stringify(output)}), /C\\+\\+ build failed for replaymod-core.*unavailable-compiler/);
    `;
    const result = spawnSync(process.execPath, ['-e', check], {
      env: { ...process.env, CXX: path.join(directory, 'unavailable-compiler') },
      encoding: 'utf8', timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert(!fs.existsSync(output));
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

async function checkCsv(service) {
  const sample = path.resolve(__dirname, '../../../RawData/footprint/Example_footprint.csv');
  const footprint = await service.import(sample, null);
  assert.equal(footprint.pointCount, 20_819);
  assert.equal(footprint.skippedRowCount, 677);
  assert.equal(footprint.photoPointCount, 0);
  assert.strictEqual(footprint.timelineTimestamps, footprint.footprintTimestamps);
  assert.strictEqual(footprint.timelineCoordinates, footprint.footprintCoordinates);

  const mixed = await service.import(sample, sample);
  assert.equal(mixed.footprintPointCount, footprint.footprintPointCount);
  assert(mixed.photoPointCount > 0);
  assert.equal(mixed.pointCount, mixed.footprintPointCount + mixed.photoPointCount);
  assert.deepEqual(mixed.footprintCoordinates, footprint.footprintCoordinates);
  assert(mixed.timelineTimestamps.every((time, i, times) => i === 0 || time >= times[i - 1]));

  const oldTimes = Array.from(footprint.footprintTimestamps);
  const restored = await service.restoreLegacySnapshot({ ...footprint, footprintTimestamps: oldTimes, timelineTimestamps: oldTimes });
  assert(restored.timelineTimestamps instanceof Float64Array);
  assert.strictEqual(restored.timelineTimestamps, restored.footprintTimestamps);
  assert.deepEqual({...restored, nativeDatasetId: footprint.nativeDatasetId}, footprint);
  await service.release(restored.nativeDatasetId);

  const restoredMixed = await service.restoreLegacySnapshot({
    ...mixed, footprintCoordinates: Array.from(mixed.footprintCoordinates), photoTimestamps: Array.from(mixed.photoTimestamps),
  });
  assert.deepEqual({...restoredMixed, nativeDatasetId: mixed.nativeDatasetId}, mixed, 'Legacy mixed archives preserve timeline order and altitude');
  const pixels = await service.timeline(restoredMixed.nativeDatasetId, {
    operation: 'photoPixels', start: mixed.timeBounds[0], end: mixed.timeBounds[1], count: 1,
  });
  assert.deepEqual(Array.from(pixels), [mixed.photoPointCount], 'A restored archive is directly queryable by its native handle');
  await assert.rejects(service.restoreLegacySnapshot({...mixed, timelineAltitudes: []}), /列长度无效/);
  await service.release(restoredMixed.nativeDatasetId);
  await service.release(mixed.nativeDatasetId);
  await service.release(footprint.nativeDatasetId);
}

async function checkFootprintLod(executable) {
  const count = 1000;
  const coordinates = Float64Array.from({length: count * 2}, (_, index) =>
    index % 2 ? 30 : (179.99 + (index >>> 1) * .00006 + 180) % 360 - 180);
  const timestamps = Float64Array.from({length: count}, (_, index) =>
    index * 1000 + (index >= 500 ? 360_000 : 0));
  const native = new NativeFootprintLod(executable, {coordinates, timestamps});
  const bounds = {west: 179.9, east: -179.9, south: 29, north: 31};
  const view = {latitude: 30, diameter: 4, previous: 'points', zoom: 8, ...bounds};
  const modes = new Set();
  try {
    for (const [zoom, expected, stride] of [
      [6, 'coarse', 31], [11, 'coarse', 18], [14, 'coarse', 3],
      [15, 'points'], [16, 'line'], [20, 'line'],
    ]) {
      for (const previous of ['points', 'line', 'coarse']) {
        const result = await native.evaluate({...view, zoom, previous});
        assert.equal(result.lod, expected);
        modes.add(result.lod);
        if (stride) {
          const anchors = [0, 500].flatMap(start => Array.from({length: Math.ceil(500 / stride)},
            (_, index) => coordinates.slice(2 * (start + index * stride), 2 * (start + index * stride) + 2)));
          assert.deepEqual(result.coordinates, Float64Array.from(anchors.flatMap(point => Array.from(point))));
        } else if (expected === "points") assert.deepEqual(result.coordinates, coordinates);
        else assert.equal(result.coordinates, undefined);
      }
    }
    const wrapped = await native.evaluate({...view, east: 180.1});
    assert.deepEqual(wrapped, await native.evaluate(view), 'equivalent dateline spans return the same anchors');
    assert.equal(modes.size, 3, 'all three LODs use the same native dataset session');
    assert.deepEqual(await native.evaluate({...view, previous: 'line', west: 10, east: 11}), {lod: 'line'});
  } finally { native.close(); }

  const stationary = new NativeFootprintLod(executable, {
    coordinates: new Float64Array(71 * 2),
    timestamps: Float64Array.from({length:71}, (_, index) => index * 1000),
  });
  try {
    const result = await stationary.evaluate({west:-1,east:1,south:-1,north:1,
      latitude:0,diameter:4,zoom:10,previous:'coarse'});
    assert.equal(result.lod, 'coarse');
    assert.deepEqual(result.coordinates, new Float64Array(6), 'long dwell retains anchors at 0, 31 and 62 s');
  } finally {stationary.close();}

  const jobs = [], published = [];
  const queue = new FootprintLodQueue(
    request => new Promise(resolve => jobs.push({request, resolve})),
    result => published.push(result.lod),
    error => assert.fail(error),
  );
  queue.request({...view, zoom: 9});
  queue.request({...view, zoom: 10});
  queue.request({...view, zoom: 11});
  jobs[0].resolve({lod: 'line'});
  await Promise.resolve();
  assert.deepEqual(jobs.map(job => job.request.zoom), [9, 11], 'only the latest queued camera is evaluated');
  assert.deepEqual(published, [], 'superseded camera results are discarded');
  jobs[1].resolve({lod: 'coarse'});
  await Promise.resolve();
  assert.deepEqual(published, ['coarse']);
  queue.request(view);
  queue.invalidate();
  jobs[2].resolve({lod: 'points'});
  await Promise.resolve();
  assert.deepEqual(published, ['coarse'], 'starting another camera gesture keeps the last ready result');
  queue.request(view);
  queue.dispose();
  jobs[3].resolve({lod: 'line'});
  await Promise.resolve();
  assert.deepEqual(published, ['coarse'], 'a disposed session cannot publish results');
}

async function checkTimelineMetrics(executable) {
  const timestamps = Float64Array.of(0, 1000, 1000, 2000, 6000, 9000, 20_000);
  const coordinates = Float64Array.of(179.99, 1, -179.999, 1, -179.998, 1, -179.997, 1,
    -179.997, 1, -179.995, 1, -179.992, 1);
  const photos = Float64Array.of(0, 0, 2000, 6000, 15_000, 20_000);
  const processed = {
    timestamps: Float64Array.of(1000, 2000, 2000, 5000, 16_000, 17_000),
    coordinates: Float64Array.of(2, 1, 2, 1, 2, 1, 2.01, 1, 2.02, 1, 2.03, 1),
    bounds: [1000, 17_000],
  };
  const session = new NativeTimelineMetrics(executable, {timestamps, coordinates, photos, processed});
  const equal = (actual, expected) => {
    assert.equal(actual.length, expected.length);
    expected.forEach((value, i) => {
      if (value === null || Number.isNaN(value)) assert(Number.isNaN(actual[i]), `sample ${i} must be missing`);
      else assert(Math.abs(actual[i] - value) <= Math.max(1, Math.abs(value)) * 1e-9, `sample ${i}: ${actual[i]} vs ${value}`);
    });
  };
  try {
    const range = {start: 0, end: 20_000, count: 8};
    equal(await session.query({operation: 'speed', ...range}),
      [2591.777847231, 1011.199578843, null, null, null, null, null, 109.156573087, 109.156573087]);
    equal(await session.query({operation: 'rawSpeed', ...range}),
      [4402.648441536, 1334.13589173, null, null, null, null, null, 109.156573087, 109.156573087]);
    equal(await session.query({operation: 'density', ...range, bandwidth: 2000}),
      [59.765625, 35.48583984375, 15.8203125, 10.7666015625, 15.8203125, 0, 0, 0, 28.125]);
    equal(await session.query({operation: 'footprintPixels', ...range}), [4, 0, 1, 1, 0, 0, 0, 1]);
    equal(await session.query({operation: 'photoPixels', ...range}), [3, 0, 1, 0, 0, 0, 1, 1]);
    const times = Float64Array.of(999, 1000, 1999, 2000, 5000, 6000, 16_000, 17_000, 17_001);
    equal(await session.query({operation: 'coverage', start: 0, end: 0, count: times.length, times}),
      [1, 1, 1, 1, 0, 0, 1, 1, 1]);
    equal(await session.query({operation: 'frameMetrics', start: 0, end: 0, count: times.length, times}),
      [1650.539625077, 1, 0, 1, 0, 1, 876.390852019, 1, null, 0, null, 0, 4002.407675191, 1, 4002.407675191, 1, 109.156573087, 1]);
    const grid = frameMetricQuery(1000, 25, 60, 64);
    const gridTimes = Float64Array.from({length: grid.count}, (_, i) => 1000 + (25 + i) * 1000 / 60);
    assert.deepEqual(await session.query(grid), await session.query({...grid, frameGrid: undefined, times: gridTimes}));
  } finally {
    session.close();
  }
  // The fitted timeline turns east at 3 s, stops at 6 s and bridges an 11 s GPS gap.
  const trajectory = {
    timestamps: Float64Array.of(0, 3000, 6000, 9000, 15000, 20000, 23000),
    coordinates: Float64Array.of(0, 0, 0, .0003, .0003, .0003, .0003, .0003, .5, .5, 1, 1, 1, 1.0003),
  };
  const map = new NativeTimelineMetrics(executable, {timestamps, coordinates, photos, trajectory});
  try {
    const courses = async times => {
      const result = await map.query({operation: 'mapFrameMetrics', start: 0, end: 0,
        count: times.length, times: Float64Array.from(times)});
      return Array.from(result.filter((_, i) => i % 4 === 2));
    };
    const order = [2999, 3000, 3001, 3500, 6000, 9000, 15000, 20000, 20500];
    const forward = await courses(order);
    assert.equal(forward[0], 0);
    assert.equal(forward[1], 0);
    assert(Math.abs(forward[2] - .06) < 1e-9);
    assert(Math.abs(forward[3] - 30) < 1e-9);
    assert(forward[4] > 89 && forward[4] < 90);
    assert.deepEqual(forward.slice(5, 8), Array(3).fill(forward[4]));
    assert(Math.abs(forward[8] - forward[7] + 30) < 1e-9);
    assert.deepEqual((await courses([...order].reverse())).reverse(), forward);
    assert.deepEqual(await courses([6000, 3001, 6000]), [forward[4], forward[2], forward[4]]);
    const grid = fps => map.query(frameMetricQuery(3000, 0, fps, fps + 1, 'mapFrameMetrics'));
    const slow = await grid(30), fast = await grid(60);
    for (let i = 0; i <= 30; ++i) assert.equal(slow[i * 4 + 2], fast[i * 8 + 2]);
  } finally {
    map.close();
  }
  const north = new NativeTimelineMetrics(executable, {photos,
    timestamps: Float64Array.of(0, 3000, 6000, 7000),
    coordinates: Float64Array.of(0, 0, -.000005, .0003, 0, .0006, .000001, .0006)});
  try {
    const values = await north.query({operation: 'mapFrameMetrics', start: 0, end: 0, count: 4,
      times: Float64Array.of(3000, 3500, 6000, 7000)});
    assert(values[2] > 358 && values[6] < 1, 'Use the short path across north');
    assert.equal(values[10], values[14], 'Sub-threshold drift must hold the course');
  } finally {
    north.close();
  }
  console.log('Native timeline matches raw and smoothed speed, continuous density, both histograms and processed coverage.');
}

async function checkTrajectoryColumns(executable) {
  const times = Float64Array.from([0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 20, 50, 90, 170], time => time * 1000);
  const coordinates = Float64Array.from(Array.from(times).flatMap(time => [time / 1e6, 1]));
  const altitudes = times.map((_, index) => index * 20);
  for (const [start, duration, expected] of [
    [30, 1, [5, 6, 7, 8, 9, 10, 11, 12, 20, 50, 90, 170]],
    [15, 55, [0, 1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 20, 50, 90, 170]],
    [1000, 1, [9, 10, 11, 12, 20, 50, 90, 170]],
  ]) {
    const [first, last] = await processNativeTrajectoryColumns(executable, {kind: 'select', timestamps: times, start, duration});
    assert.deepEqual(Array.from(times.subarray(first, last), time => time / 1000), expected);
  }
  const point = (timeSeconds, extra = {}) => ({timeSeconds, longitude: timeSeconds / 1000, latitude: 1, ...extra});
  const result = {videoStartSeconds: 2, videoEndSeconds: 5,
    points: [point(2, {heading: 10}), point(3.5), point(5, {altitude: NaN})],
    contextPoints: [point(1, {heading: 45}), point(4), point(6, {heading: 19})]};
  const native = await processNativeTrajectoryColumns(executable, {kind: 'merge',
    raw: {timestamps: times, coordinates, altitudes}, result: packMotionGpsResult(result)});
  assert.deepEqual(Array.from(native.timeline.timestamps), [0, 1000, 1000, 2000, 3500, 5000, ...times.slice(7)]);
  assert.deepEqual(Array.from(native.timeline.coordinates.slice(6, 12)), [.002, 1, .0035, 1, .005, 1]);
  assert.deepEqual(Array.from(native.timeline.altitudes.slice(0, 7)), [0, 20, 40, 60, 90, NaN, 140]);
  assert.deepEqual(Array.from(native.processed.timestamps), [1000, 2000, 3500, 5000, 6000]);
  assert.deepEqual(Array.from(native.processed.altitudes), [45, 10, NaN, NaN, 19]);
  console.log('Native trajectory columns match context selection, altitude interpolation, explicit NaN and heading merge.');
}

async function checkDatasetService(executable) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-datasets-'));
  const service = new NativeDatasets(executable);
  const filename = path.join(directory, '足迹.csv');
  const start = 1_800_000_000;
  fs.writeFileSync(filename, 'dataTime,longitude,latitude,elevation\n' +
    Array.from({length: 21}, (_, i) => `${start + i},${120 + i * .0001},30,${i + 300}`).join('\n'));
  try {
    await service.ping();
    await checkCsv(service);
    const snapshot = path.join(directory, 'snapshot.bin');
    const source = await service.import(filename, null, snapshot);
    assert.equal(fs.readFileSync(snapshot).toString('ascii', 0, 8), 'RMRCOL01');
    const restored = await service.import('', null, snapshot, source.sourceName);
    assert.deepEqual(restored.timelineCoordinates, source.timelineCoordinates);
    await service.release(restored.nativeDatasetId);
    const id = source.nativeDatasetId;
    assert.equal(source.pointCount, 21);
    assert.strictEqual(source.timelineTimestamps, source.footprintTimestamps);
    const [range, counts, lod] = await Promise.all([
      service.select(id, start + 3, 4),
      service.timeline(id, {operation: 'footprintPixels', start: start * 1000, end: (start + 20) * 1000, count: 2}),
      service.footprint(id, {previous:'points', zoom:14, latitude:30, diameter:4, west:119,east:121,south:29,north:31}),
    ]);
    assert.deepEqual(range, [0,21]);
    assert.deepEqual(Array.from(counts), [10,11]);
    assert.ok(['points','line','coarse'].includes(lod.lod));
    const pathView = {previous: 'points', zoom: 20, latitude: 30, diameter: 4,
      west: 119, east: 121, south: 29, north: 31, nativePaths: true};
    const excluded = [[start * 1000, (start + 1) * 1000]];
    const nativePath = await service.footprint(id, pathView, excluded);
    assert.equal(nativePath.lod, 'line');
    assert.equal(nativePath.paths.length, 1);
    assert.equal(nativePath.paths[0].length, 19);
    assert.deepEqual(nativePath.paths[0][0], [120.0002, 30]);
    assert.deepEqual(await service.footprint(id, pathView, excluded), nativePath);
    const changedPath = await service.footprint(id, pathView, [[start * 1000, (start + 2) * 1000]]);
    assert.equal(changedPath.paths[0].length, 18);

    const uploaded = new NativeFootprintLod(executable, {
      coordinates: source.footprintCoordinates.subarray(4), timestamps: source.footprintTimestamps.subarray(2),
    });
    try {
      assert.deepEqual(await uploaded.evaluate(pathView), nativePath, 'Uploaded and resident samples return the same viewport geometry');
      assert.deepEqual(await uploaded.evaluate({...pathView, nativePaths: false}), {lod: 'line'});
    } finally {
      uploaded.close();
    }

    const overlaps = [[(start + 5) * 1000, (start + 8) * 1000], [(start + 3) * 1000, (start + 6) * 1000],
      [(start + 4) * 1000, (start + 4) * 1000]];
    const webColumns = excludeFootprintIntervals(source.footprintCoordinates, source.footprintTimestamps, overlaps);
    const webLod = new NativeFootprintLod(executable, webColumns);
    try {
      const resident = await service.footprint(id, pathView, overlaps);
      assert.deepEqual(await webLod.evaluate(pathView), resident, 'The browser and resident dataset omit the same overlapping flight intervals');
      assert.equal(resident.paths[0].length, 15);
    } finally {
      webLod.close();
    }

    const dateline = new NativeFootprintLod(executable, {
      coordinates: Float64Array.of(179.9, 0, -179.9, 4, -179.7, 0, 0, 0, 1, 0),
      timestamps: Float64Array.of(0, 1000, 2000, 303000, 304000),
    });
    try {
      const visible = await dateline.evaluate({...pathView, previous: 'line', west: 179.85, east: -179.65, south: -1, north: 5});
      assert.equal(visible.lod, 'line');
      assert.equal(visible.paths.length, 1);
      assert.equal(visible.paths[0].length, 3);
      assert(Math.abs(visible.paths[0][1][0] - 180.1) < 1e-9);
      assert.equal(visible.paths[0][1][1], 2);
    } finally {
      dateline.close();
    }


    const progress = [];
    const motion = await service.fit(id, start + 3, start + 7, 5, [], new AbortController().signal,
      update => progress.push(update));
    assert.deepEqual(progress, [{completed:1,total:1}]);
    assert.notEqual(motion.nativeDatasetId, id);
    assert.equal(motion.display.timeline.timestamps.length, 37);
    assert.equal(motion.display.timeline.altitudes[3], 303);
    const exportSlice = await service.exportSlice(motion.nativeDatasetId, (start + 4) * 1000, (start + 5) * 1000);
    assert.ok(Math.abs(exportSlice.timelineTimestamps[0] - (start + 3.8) * 1000) < .001);
    assert.equal(exportSlice.timelineTimestamps.at(-1), (start + 5) * 1000);
    assert.deepEqual(exportSlice.footprintTimestamps, source.footprintTimestamps.slice(3, 6));
    assert.deepEqual(exportSlice.processedMotion.timeBounds, [(start + 3) * 1000, (start + 7) * 1000]);
    const course = await service.courseTrack(motion.nativeDatasetId, (start + 4) * 1000, (start + 5) * 1000);
    assert.equal(course.timelineTimestamps[0], source.timelineTimestamps[0], 'Course needs positions before the render slice');
    assert.equal(course.timelineTimestamps.at(-1), (start + 5) * 1000);
    assert.deepEqual(course.processedMotion.footprintTimestamps, source.footprintTimestamps.slice(0, 6));
    assert.deepEqual(course.processedMotion.timeBounds, source.timeBounds);
    const tracks = await service.exportTracks(motion.nativeDatasetId, (start + 4) * 1000, (start + 5) * 1000, true);
    assert.deepEqual(tracks.movement, course, 'The shared map export preparation uses the same course history');
    assert.equal(tracks.trajectory.timelineTimestamps[0], source.timelineTimestamps[0]);
    assert.equal((await service.exportTracks(motion.nativeDatasetId, (start + 4) * 1000, (start + 5) * 1000, false)).movement, undefined);
    const fullHeading = await service.headingTrack(motion.nativeDatasetId, (start + 4) * 1000, (start + 5) * 1000, start * 1000, {
      times: Float64Array.from({length: 20}, (_, index) => 500 + index * 1000),
      headings: new Float64Array(20).fill(80),
    });
    assert.deepEqual(Array.from(fullHeading.times), [3500, 4500, 5500]);
    assert.equal(fullHeading.anchors.length, 1);
    assert.equal(fullHeading.anchors[0].time, 10_000, 'The anchor uses the whole recording, even for a one-second export');
    assert.ok(Math.abs(fullHeading.anchors[0].offset - 10) < .001);
    const coverage = await service.timeline(motion.nativeDatasetId, {
      operation:'coverage', start:0, end:0,count:1,times:Float64Array.of((start + 5) * 1000),
    });
    assert.deepEqual(Array.from(coverage),[1]);

    const ground = new Float64Array(source.pointCount);
    const groundPath = path.join(directory, 'ground.bin');
    const cachePath = path.join(directory, 'flight-terrain.sqlite3');
    const fixture = buildMapResourceFixture(directory);
    const terrain = 'https://api.maptiler.com/tiles/terrain-rgb-v2/';
    const metadata = format => terrain + 'tiles.json?key=fixture-' + format;
    const template = format => terrain + '{z}/{x}/{y}.' + format;
    const png = require('pngjs').PNG.sync.write({width: 1, height: 1, data: Buffer.of(1, 134, 160, 255)});
    const webp = Buffer.from('UklGRiIAAABXRUJQVlA4TBUAAAAvAUAAAB8whhPw0f/5jyUi7EJE/yMA', 'base64');
    seedMapResourceCache(fixture, cachePath, [
      [metadata('png'), Date.now(), JSON.stringify({maxzoom: 0, tiles: [template('png')]})],
      [metadata('webp'), Date.now(), JSON.stringify({maxzoom: 0, tiles: [template('webp')]})],
      [terrain + '0/0/0.png', Date.now(), png],
      [terrain + '0/0/0.webp', Date.now(), webp],
    ]);
    const signal = new AbortController().signal;
    const empty = {count: 0, start: 0, through: 0, filename: ''};
    const screeningProgress = [];
    await assert.rejects(service.screenFlights(id, empty, 0, 100, groundPath, cachePath,
      'https://example.com/tiles.json', signal, () => {}), /地形数据源/);
    assert.equal(fs.existsSync(groundPath), false, 'Failed screening never writes a checkpoint');
    const run = await service.screenFlights(id, empty, 0, 100, groundPath, cachePath,
      metadata('png'), signal, update => screeningProgress.push(update));
    assert.equal(screeningProgress[0].completed, 0);
    assert.equal(screeningProgress.at(-1).pointCount, source.pointCount);
    assert.equal(screeningProgress.at(-1).throughTimestamp, source.timelineTimestamps.at(-1));
    assert.equal(run.replaceFromTimestamp, -8 * 3600_000);
    const samples = fs.readFileSync(groundPath);
    assert.equal(samples.toString('ascii', 0, 8), 'RMRDEM01');
    for (let offset = 32; offset < samples.length; offset += 8) assert.equal(samples.readDoubleLE(offset), 0);

    const resume = {count: source.pointCount, start: source.timelineTimestamps[0],
      through: source.timelineTimestamps.at(-1), filename: groundPath};
    const resumed = await service.screenFlights(id, resume, 0, 100, groundPath, cachePath, '', signal, () => {});
    assert.deepEqual(resumed.packed, run.packed, 'A complete checkpoint resumes without looking up terrain metadata');
    const summary = unpackFlightSummary(resumed.packed, 100);
    assert.equal(summary.flyingCount, source.pointCount);
    assert.equal(summary.trips.length, 1);
    assert.equal(summary.trips[0].leg.before.timestamp, source.timelineTimestamps[0]);
    assert.equal(summary.trips[0].leg.after.timestamp, source.timelineTimestamps.at(-1));
    const standalone = await detectNativeFlights(executable, source.timelineCoordinates, source.timelineTimestamps,
      source.timelineAltitudes, ground, 100);
    assert.deepEqual(unpackFlightSummary(standalone, 100), summary);

    const webpPath = path.join(directory, 'ground-webp.bin');
    await service.screenFlights(id, empty, 0, 100, webpPath, cachePath, metadata('webp'), signal, () => {});
    const webpSamples = fs.readFileSync(webpPath);
    assert.equal(webpSamples.length, samples.length);
    for (let offset = 32; offset < webpSamples.length; offset += 8) {
      const height = webpSamples.readDoubleLE(offset);
      assert(height >= 0 && height <= 0.31, 'WebP terrain decoding must preserve the underlying RGB heights');
    }

    const migrated = path.join(directory, 'migrated-ground.bin');
    fs.writeFileSync(migrated, encodeFlightGroundSnapshot(resume.start, resume.through, ground));
    const fromLegacyFile = await service.screenFlights(id, {...resume, filename: migrated}, 0, 100,
      groundPath, cachePath, '', signal, () => {});
    assert.deepEqual(fromLegacyFile.packed, resumed.packed, 'Migrated elevations resume from a file reference');

    const threeDaysCsv = path.join(directory, 'three-days.csv');
    const dailyStart = new Date(2027, 0, 13, 12).valueOf();
    fs.writeFileSync(threeDaysCsv, 'dataTime,longitude,latitude,elevation\n' +
      Array.from({length: 3}, (_, index) => `${dailyStart / 1000 + index * 86400},120,30,300`).join('\n'));
    const threeDays = await service.import(threeDaysCsv, null, path.join(directory, 'three-days.bin'));
    const dailyCheckpoint = path.join(directory, 'daily-ground.bin');
    fs.writeFileSync(dailyCheckpoint, encodeFlightGroundSnapshot(dailyStart, dailyStart, Float64Array.of(13)));
    const dailyProgress = [];
    await service.screenFlights(threeDays.nativeDatasetId, {count: 1, start: dailyStart, through: dailyStart, filename: dailyCheckpoint},
      0, 100, dailyCheckpoint, cachePath, metadata('png'), signal, update => dailyProgress.push(update));
    assert.deepEqual(dailyProgress.map(update => [update.completed, update.total, update.pointCount]), [[1, 3, 0], [2, 3, 2], [3, 3, 3]]);
    const dailySamples = fs.readFileSync(dailyCheckpoint);
    assert.deepEqual([32, 40, 48].map(offset => dailySamples.readDoubleLE(offset)), [13, 0, 0]);
    await service.release(threeDays.nativeDatasetId);

    const aborted = new AbortController();
    const cancelled = service.fit(id, start + 3, start + 7, 5, [], aborted.signal, () => {});
    aborted.abort();
    await assert.rejects(cancelled, {name:'AbortError'});
    await service.release(id);
    await assert.rejects(service.select(id,start,1), /closed/);
    assert.deepEqual(Array.from(await service.timeline(motion.nativeDatasetId, {
      operation:'coverage', start:0,end:0,count:1,times:Float64Array.of((start + 5) * 1000),
    })), [1]);
    await service.release(motion.nativeDatasetId);
  } finally {
    service.close();
    fs.rmSync(directory, {recursive:true,force:true});
  }
  console.log('Resident dataset services passed concurrent handle queries, fitting, cancellation, flights and independent lifetimes.');
}

async function check(executable) {
  const { status, stdout, error } = spawnSync(executable, [], {
    input: 'hello 2\nping\nhello 1\nping\n',
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(error);
  assert.equal(status, 0);
  assert.deepEqual(stdout.trim().split(/\r?\n/), ['error unsupported-command', 'error unsupported-command', 'ready 1', 'pong']);

  const missing = new NativeDatasets(executable + '.missing');
  try {
    await assert.rejects(missing.ping(), { code: 'ENOENT' });
  } finally {
    missing.close();
  }
  await checkDatasetService(executable);
  await checkFootprintLod(executable);
  await checkTimelineMetrics(executable);
  await checkTrajectoryColumns(executable);
  await checkTrajectory(executable);
  await checkTrajectoryWorker(executable);
  console.log('Native core handshake, ping, EOF shutdown and missing executable checks passed.');
  console.log('Native CSV imports the tracked footprint, combines a photo source and restores cached columns.');
  console.log('Native footprint LOD matches expected anchors across viewport changes and discards superseded results.');
}

async function checkTrajectoryWorker(executable) {
  const entry = require.resolve('../../apps/desktop/src/main/trajectoryWorker.ts');
  const worker = new Worker(`
    require(${JSON.stringify(require.resolve('../load-typescript.cjs'))});
    require(${JSON.stringify(entry)});
  `, { eval: true, workerData: executable });
  try {
    const start = 1_800_000_000;
    for (const [duration, sampleRateHz] of [[60, 5], [1800, 10]]) {
      const messages = on(worker, 'message', { signal: AbortSignal.timeout(15_000) });
      const points = Array.from({length: duration + 1}, (_, index) => ({
        timeSeconds: start + index, longitude: 120 + index * 0.0001, latitude: 30,
      }));
      worker.postMessage({start, end: start + duration, points, samples: [], sampleRateHz});
      const progress = [];
      for await (const [message] of messages) {
        if ('progress' in message) {
          progress.push(message.progress);
          continue;
        }
        assert(!message.error, message.error);
        assert.equal(message.result.pointCount, duration * sampleRateHz + 1);
        assert.equal(progress.at(-1)?.completed, message.result.fittedWindows);
        break;
      }
    }
  } finally { await worker.terminate(); }
}

async function checkTrajectory(executable) {
  const start = 1_800_000_000.125;
  const fixtures = [];
  const samples = [];
  const curved = [];
  const withheld = [];
  let east = 0, north = 0;
  const scale = 6371000 * Math.PI / 180;
  for (let i = 0; i <= 2400; i++) {
    const time = i / 40, heading = .7 * Math.sin(time / 10) + .3 * Math.sin(time / 3);
    samples.push({ timeSeconds: time, quaternion: [Math.cos(heading / 2), 0, 0, -Math.sin(heading / 2)] });
    if (i % 80 === 0) (time <= 12 || time >= 50 ? curved : withheld).push({
      timeSeconds: start + time, longitude: east / scale, latitude: north / scale, altitude: 10 + time,
    });
    east += Math.sin(heading) * .25;
    north += Math.cos(heading) * .25;
  }
  fixtures.push({ samples, points: curved, seconds: 60, rate: 10, attitude: true });
  fixtures.push({ samples: [], points: Array.from({ length: 81 }, (_, i) => ({
    timeSeconds: start + i * 10,
    longitude: ((179.99 + i * .01 + 540) % 360) - 180,
    latitude: 40 + i * .0001,
    altitude: i % 3 === 0 ? undefined : i * 2,
  })), seconds: 800, rate: 10, crossesDateline: true });
  fixtures.push({ samples: [], points: [
    { timeSeconds: start - 30, longitude: 100, latitude: 30 },
    { timeSeconds: start - 1, longitude: 100, latitude: 30, altitude: 48 },
    { timeSeconds: start + 1, longitude: 100.04, latitude: 30.04, altitude: 49 },
    { timeSeconds: start + 2, longitude: 100.0002, latitude: 30, altitude: 50 },
    { timeSeconds: start + 2, longitude: 100.01, latitude: 30.01, altitude: 80 },
    { timeSeconds: start + 20, longitude: 100.001, latitude: 30, altitude: 80 },
    { timeSeconds: start + 40, longitude: 100.01, latitude: 30, altitude: 60 },
  ], seconds: 27.03, rate: 10, corrected: 1 });
  for (const rate of [5, 24, 120]) fixtures.push({ ...fixtures[0], samples: [], seconds: 60, rate, attitude: false });

  for (const { samples, points, seconds, rate, attitude, corrected, crossesDateline } of fixtures) {
    const progress = [];
    const end = start + seconds;
    const native = unpackMotionGpsResult(await fitNativeTrajectory(executable, samples, points, start, end, rate,
      undefined, update => progress.push(update)));
    assert.equal(native.fittedWindows, 1);
    assert.deepEqual(progress, [{completed: 1, total: 1}]);
    const sampleRate = Math.min(rate, 60);
    assert.equal(native.points.length, Math.ceil((end - start) * sampleRate) + 1);
    assert.equal(native.points[0].timeSeconds, start);
    assert.equal(native.points.at(-1).timeSeconds, end);
    assert.equal(native.contextPoints.length, 8 * sampleRate);
    assert.equal(native.contextPoints[0].timeSeconds, start - 4);
    assert.equal(native.contextPoints.at(-1).timeSeconds, end + 4);
    for (const point of [...native.points, ...native.contextPoints]) {
      assert(Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180);
    }
    if (corrected) assert.equal(native.correctedPoints, corrected);
    if (crossesDateline) {
      assert(native.bridgedIntervals === 0 && native.points.some(point => point.longitude < -179));
      assert(native.points.some(point => point.altitude === undefined));
      for (const time of [236, 296, 476, 536, 716, 776]) {
        const i = time * sampleRate;
        const [a, b, c] = native.points.slice(i - 1, i + 2);
        assert(Math.abs(c.latitude - 2*b.latitude + a.latitude) * scale * sampleRate < .01);
      }
    }
    if (attitude) {
      assert(native.attitudeConstraints > 0);
      assert(native.points.every(point => Number.isFinite(point.heading)), 'Absolute attitude heading must reach every fitted video sample');
      const gpsOnly = unpackMotionGpsResult(await fitNativeTrajectory(executable, [], points, start, end, rate));
      assert(gpsOnly.points.every(point => point.heading === undefined), 'Velocity-only fits must not masquerade as attitude headings');
      const rmse = fit => Math.sqrt(withheld.reduce((sum, point) => {
        const estimate = fit.points[Math.round((point.timeSeconds - start) * rate)];
        return sum + (scale * Math.hypot(estimate.longitude - point.longitude, estimate.latitude - point.latitude)) ** 2;
      }, 0) / withheld.length);
      assert(rmse(native) < rmse(gpsOnly) * .75, 'Attitude must improve the withheld 38 s gap');
    }
  }
  const parked = unpackMotionGpsResult(await fitNativeTrajectory(executable, [], [curved[0]], start, start + 15, 5));
  assert(parked.points.every(point => Math.abs(point.latitude) < 1e-10 && Math.abs(point.longitude) < 1e-10));
  const stopAndGo = unpackMotionGpsResult(await fitNativeTrajectory(executable, [],
    [[0, 0], [3, 30], [8, 30], [11, 60]].map(([time, metres]) => ({
      timeSeconds: start + time, longitude: 100 + metres / scale, latitude: 30,
    })), start, start + 11, 20));
  const stop = stopAndGo.points.slice(60, 161);
  assert(stop.every(point => point.longitude === stop[0].longitude && point.latitude === stop[0].latitude),
    'Moving samples outside a stop must not introduce displacement or speed inside it');
  assert(stopAndGo.points[59].longitude < stop[0].longitude);
  assert(stopAndGo.points[161].longitude > stop[0].longitude);
  const parkedTurn = unpackMotionGpsResult(await fitNativeTrajectory(executable, [
    {timeSeconds: 0, quaternion: [1, 0, 0, 0]},
    {timeSeconds: 1, quaternion: [Math.SQRT1_2, 0, 0, Math.SQRT1_2]},
  ], [curved[0]], start, start + 15, 5));
  assert.equal(parkedTurn.points[0].heading, 0);
  assert(Math.abs(parkedTurn.points[5].heading - 90) < 1e-8, 'The arrow must follow measured yaw while GPS is stationary');
  assert.equal(parkedTurn.points[10].heading, undefined, 'Missing attitude must still fall back to trajectory direction');
  const changingMount = unpackMotionGpsResult(await fitNativeTrajectory(executable,
    Array.from({length: 4801}, (_, i) => ({
      timeSeconds: i / 10, quaternion: i < 2400 ? [1, 0, 0, 0] : [0, 0, 0, 1],
    })),
    Array.from({length: 97}, (_, i) => ({
      timeSeconds: start + i * 5, longitude: 0, latitude: i * 0.0002,
    })), start, start + 480, 5));
  assert.equal(changingMount.fittedWindows, 1);
  assert(changingMount.attitudeConstraints > 350, 'Local camera calibration must survive a heading offset change without splitting the fit');
  await assert.rejects(fitNativeTrajectory(executable, [], [], start, start + 60, 5), /GPS/);
  await assert.rejects(fitNativeTrajectory(executable + '.missing', [], curved, start, start + 60, 5), {code: 'ENOENT'});
  const controller = new AbortController();
  const cancelledProgress = [];
  const active = fitNativeTrajectory(executable, [], fixtures[1].points, start, start + 800, 60, controller.signal,
    update => cancelledProgress.push(update));
  controller.abort();
  await assert.rejects(active, { name: 'AbortError' });
  assert.deepEqual(cancelledProgress, []);
  console.log('Native trajectory fit passed sampling, attitude, whole-interval continuity, dateline and missing altitude checks.');
}

async function runCheck() {
  checkMissingCompiler();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-native-core-check-'));
  const executable = path.join(directory, process.platform === 'win32' ? 'replaymod-core.exe' : 'replaymod-core');
  try {
    await check(buildCore(false, executable));
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

runCheck().catch(error => { console.error(error); process.exitCode = 1; });
