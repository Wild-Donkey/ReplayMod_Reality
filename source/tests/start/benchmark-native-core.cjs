const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const { buildCore } = require('../../scripts/native/build-core.cjs');

require('../load-typescript.cjs');
const { NativeDatasets, encodeFlightGroundSnapshot } = require('../../apps/desktop/src/main/nativeDatasets.ts');
const { detectNativeFlights } = require('../../apps/desktop/src/main/nativeFlightDetection.ts');
const { unpackFlightDetection, unpackFlightSummary } = require('../../apps/desktop/src/shared/flightDetection.ts');
const { processNativeTrajectoryColumns } = require('../../apps/desktop/src/main/nativeTrajectoryColumns.ts');
const { NativeTimelineMetrics } = require("../../apps/desktop/src/main/nativeTimelineMetrics.ts");
const { readNativeLocationCsv } = require('../../apps/desktop/src/main/nativeLocationCsv.ts');
const { fitNativeTrajectory } = require('../../apps/desktop/src/main/nativeTrajectoryFit.ts');
const { extractDjiOrientation } = require('../../packages/media/src/dji.ts');
const { packMotionGpsResult, unpackMotionGpsResult } = require('../../apps/desktop/src/shared/motionGpsWire.ts');

// Optional comparison reads the pre-migration implementations from Git.
const baselineRevision = process.env.REPLAYMOD_BENCH_BASELINE;
const Module = require('node:module');
function baselineModule(relativePath) {
  if (!baselineRevision) return {};
  const filename = path.resolve(__dirname, '../../apps/desktop/src/renderer', relativePath);
  const previous = execFileSync('git', ['show', `${baselineRevision}:source/apps/desktop/src/renderer/${relativePath}`], {encoding: 'utf8'});
  const reference = new Module(filename, module);
  reference.filename = filename;
  reference.paths = module.paths;
  const {outputText} = ts.transpileModule(previous, {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
  });
  reference._compile(outputText, filename);
  return reference.exports;
}

const repetitions = 6;
function median(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = sorted.length / 2;
  return Number(((sorted[middle - 1] + sorted[middle]) / 2).toFixed(2));
}

function fixture(directory, name, count) {
  const file = path.join(directory, name);
  const handle = fs.openSync(file, 'w');
  try {
    fs.writeSync(handle, 'dataTime,longitude,latitude,stepType,elevation\n');
    for (let offset = 0; offset < count; offset += 10_000) {
      const rows = Array.from({ length: Math.min(10_000, count - offset) }, (_, i) =>
        `${1700000000 + count - offset - i},${120 + (i % 100) / 10000},30.25,0,15\n`);
      fs.writeSync(handle, rows.join(''));
    }
  } finally { fs.closeSync(handle); }
  return file;
}

async function csvBench(core) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-csv-bench-'));
  try {
    const small = path.resolve(__dirname, '../../../RawData/footprint/Example_footprint.csv');
    const medium = fixture(directory, '100k.csv', 100_000);
    const large = fixture(directory, '500k.csv', 500_000);
    const photos = fixture(directory, 'photos.csv', 100_000);
    for (const [label, footprint, photo] of [
      ['example', small, null], ['100k', medium, null], ['500k', large, null], ['500k + 100k photos', large, photos],
    ]) {
      const result = await measureNative(() => readNativeLocationCsv(core, footprint, photo));
      console.log(label, result);
    }
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

async function measureNative(fit) {
  const samples = [];
  let result;
  for (let iteration = 0; iteration <= repetitions; iteration++) {
    const start = performance.now();
    result = await fit();
    if (iteration) samples.push(performance.now() - start);
  }
  return { points: result.pointCount, cppMs: median(samples) };
}

async function trajectoryBench(core) {
  for (const seconds of [60, 600, 3600]) {
    const base = 1800000000;
    const gps = Array.from({ length: seconds + 1 }, (_, i) => ({
      timeSeconds: base + i, longitude: 116 + Math.sin(i / 30) * .01, latitude: 40 + i / 12000,
    }));
    const imu = Array.from({ length: seconds * 40 + 1 }, (_, i) => {
      const yaw = Math.sin(i / 1200);
      return { timeSeconds: i / 40, quaternion: [Math.cos(yaw / 2), 0, 0, Math.sin(yaw / 2)] };
    });
    const result = await measureNative(() => fitNativeTrajectory(core, imu, gps, base, base + seconds, 10));
    console.log(`${seconds} s / 10 Hz`, result);
  }
}

async function djiBench(core, video, csv) {
  assert(video && csv, 'Usage: npm run bench:native -- dji <video> <footprint CSV>');
  const probe = JSON.parse(execFileSync(process.env.REPLAYMOD_FFPROBE || 'ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:format_tags=creation_time', '-of', 'json', video,
  ], { encoding: 'utf8', timeout: 30_000 }));
  const start = Date.parse(probe.format.tags?.creation_time) / 1000;
  const duration = Number(probe.format.duration);
  assert(Number.isFinite(start) && Number.isFinite(duration) && duration > 0, 'Missing video capture time or duration');
  const dataset = await readNativeLocationCsv(core, csv);
  const times = Float64Array.from(dataset.footprintTimestamps);
  const [first, last] = await processNativeTrajectoryColumns(core, {kind: 'select', timestamps: times, start, duration});
  const points = Array.from(times.subarray(first, last), (time, index) => ({
    timeSeconds: time / 1000, longitude: dataset.footprintCoordinates[(first + index) * 2],
    latitude: dataset.footprintCoordinates[(first + index) * 2 + 1],
  }));
  const fixesInClip = points.filter(point => point.timeSeconds >= start && point.timeSeconds <= start + duration).length;
  assert(fixesInClip >= 2, 'Need at least two GPS fixes within the video capture time range');

  const extractStart = performance.now();
  const attitude = await extractDjiOrientation(video, process.env.REPLAYMOD_EXIFTOOL || 'exiftool');
  const extractMs = Number((performance.now() - extractStart).toFixed(2));
  assert(attitude.length, 'ExifTool found no valid DJI quaternions');
  const end = start + duration;
  const fit = () => fitNativeTrajectory(core, attitude, points, start, end, 10);
  const native = unpackMotionGpsResult(await fit());
  assert(native.attitudeConstraints > 0, 'The clip must exercise attitude constraints');
  assert.equal(native.points[0].timeSeconds, start);
  assert.equal(native.points.at(-1).timeSeconds, end);
  console.log({ duration, fixesInClip, quaternionCount: attitude.length, constraints: native.attitudeConstraints,
    extractMs, ...await measureNative(fit) });
}

async function timelineBench(executable) {
  const start = 1800000000000, count = 500_000;
  const timestamps = Float64Array.from({ length: count }, (_, i) => start + i * 1000);
  const coordinates = Float64Array.from({ length: count * 2 }, (_, i) => i % 2 ? 30 : 120 + i / 1e8);
  const dataset = {footprintTimestamps: timestamps, footprintCoordinates: coordinates};
  const {metricCurve, pixelDensity, smoothSpeedCurve} = baselineModule("features/timeline/metrics.ts");
  const queries = [
    ['speed', 3840, (a, b) => smoothSpeedCurve(dataset, a, b, 3840)],
    ['density', 3840, (a, b) => metricCurve(dataset, 'density', a, b, 3840, 60_000)],
    ['footprintPixels', 1920, (a, b) => pixelDensity(timestamps, a, b, 1920)],
  ];
  const initial = [];
  for (let i = 0; i <= repetitions; i++) {
    const time = performance.now();
    const session = new NativeTimelineMetrics(executable, {timestamps, coordinates, photos: new Float64Array()});
    try {
      await session.query({operation: 'speed', start, end: start, count: 0});
      if (i) initial.push(performance.now() - time);
    } finally { session.close(); }
  }
  console.log('initial dataset upload and point query', {nativeMs: median(initial)});
  const session = new NativeTimelineMetrics(executable, {timestamps, coordinates, photos: new Float64Array()});
  try {
    for (const window of [600_000, 86_400_000]) {
      for (const [operation, samples, reference] of queries) {
        const typescript = [], native = [];
        for (let i = 0; i <= repetitions; i++) {
          const a = start + (i * .75 + .0001) * window;
          let time = performance.now();
          if (baselineRevision) {
            reference(a, a + window);
            if (i) typescript.push(performance.now() - time);
          }
          time = performance.now();
          await session.query({operation, start: a, end: a + window, count: samples, bandwidth: 60_000});
          if (i) native.push(performance.now() - time);
        }
        console.log(operation, {window, ...(baselineRevision ? {typescriptMs: median(typescript)} : {}), nativeMs: median(native)});
      }
    }
  } finally { session.close(); }
}

async function compare(label, reference, native, validate) {
  const typescript = [], cpp = [];
  for (let i = 0; i <= repetitions; i++) {
    let previous;
    if (reference) {
      const start = performance.now();
      previous = reference();
      if (i) typescript.push(performance.now() - start);
    }
    const start = performance.now();
    const current = await native();
    if (i) cpp.push(performance.now() - start);
    validate(current, previous);
  }
  console.log(label, {...(reference ? {typescriptMs: median(typescript)} : {}), nativeMs: median(cpp)});
}

async function flightBench(core) {
  const {detectFlight} = baselineModule("features/map/flightDetection.ts");
  for (const count of [20_000, 500_000]) {
    const times = Float64Array.from({length: count}, (_, i) => 1_800_000_000_000 + i * 10_000);
    const coordinates = Float64Array.from({length: count * 2}, (_, i) => i % 2 ? 30 : 120 + i * .00001);
    const ground = new Float64Array(count).fill(20);
    const altitudes = Float64Array.from({length: count}, (_, i) => i % 100 < 20 ? 3000 + i % 17 : 30);
    const native = async () => unpackFlightDetection(await detectNativeFlights(core, coordinates, times, altitudes, ground, 100),
      coordinates, times, altitudes, ground, 100);
    await compare(`flight / ${count} points`, detectFlight && (() => detectFlight(coordinates, times, altitudes, ground)), native, (result, old) => {
      assert.equal(result.flyingCount, count / 5);
      if (old) {
        assert.equal(result.flyingCount, old.flyingCount);
        assert.equal(result.trips.length, old.trips.length);
        assert.equal(result.segments.length, old.segments.length);
      }
    });
  }
}

async function trajectoryColumnsBench(core) {
  const {motionInputPoints, withProcessedTrajectory} = baselineModule("features/timeline/processedTrajectory.ts");
  const count = 500_000, start = 1_800_000_000, clipStart = start + 10_000, duration = 600;
  const timestamps = Float64Array.from({length: count}, (_, i) => (start + i) * 1000);
  const coordinates = Float64Array.from({length: 2 * count}, (_, i) => i % 2 ? 30 : 120 + i * 1e-6);
  const altitudes = timestamps.map((_, i) => i % 100);
  const raw = {timelineTimestamps: timestamps, timelineCoordinates: coordinates, timelineAltitudes: altitudes,
    footprintTimestamps: timestamps, footprintCoordinates: coordinates};
  await compare('trajectory selection / 500000 source points, 10 min',
    motionInputPoints && (() => motionInputPoints(raw, clipStart, duration)), async () => {
      const [first, last] = await processNativeTrajectoryColumns(core, {kind: 'select', timestamps, start: clipStart, duration});
      return Array.from(timestamps.subarray(first, last), (time, i) => ({
        timeSeconds: time / 1000, longitude: coordinates[(first + i) * 2], latitude: coordinates[(first + i) * 2 + 1],
      }));
    }, (result, old) => {
      assert(result.length > duration);
      if (old) assert.deepEqual(result, old);
    });
  const points = Array.from({length: duration * 60 + 1}, (_, i) => ({
    timeSeconds: clipStart + i / 60, longitude: 120 + i * 1e-7, latitude: 30,
  }));
  const result = {points, contextPoints: [], videoStartSeconds: clipStart, videoEndSeconds: clipStart + duration};
  await compare('trajectory merge / 500000 source points, 36001 fitted points',
    withProcessedTrajectory && (() => withProcessedTrajectory(raw, result)),
    () => processNativeTrajectoryColumns(core, {
      kind: 'merge', raw: {timestamps, coordinates, altitudes}, result: packMotionGpsResult(result),
    }), (merged, old) => {
      assert.equal(merged.processed.timestamps.length, points.length);
      if (old) {
        assert.equal(merged.timeline.timestamps.length, old.timelineTimestamps.length);
        assert.equal(merged.timeline.altitudes[10_001], old.timelineAltitudes[10_001]);
      }
    });
}

async function residentBench(core) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-resident-bench-'));
  const service = new NativeDatasets(core);
  try {
    const csv = fixture(folder, '500k.csv', 500_000);
    const dataset = await service.import(csv, null);
    const id = dataset.nativeDatasetId;
    const first = dataset.timeBounds[0] / 1000 + 10_000;
    const selection = [], timeline = [];
    for (let i = 0; i <= repetitions; i++) {
      const start = first + i * 1000;
      let tick = performance.now();
      const [begin, end] = await service.select(id, start, 600);
      assert.ok(end - begin > 600);
      if (i) selection.push(performance.now() - tick);
      tick = performance.now();
      const curve = await service.timeline(id, {operation:'speed',
        start:start * 1000, end:(start + 86_400) * 1000, count:3840});
      assert.equal(curve.length, 3841);
      if (i) timeline.push(performance.now() - tick);
    }
    console.log('resident / 500000 points', {selectionMs:median(selection), timeline24hMs:median(timeline)});
    const {pixelDensity} = baselineModule('features/timeline/metrics.ts');
    const {motionInputPoints} = baselineModule('features/timeline/processedTrajectory.ts');
    const query = {operation:'footprintPixels', start:first * 1000, end:(first + 86_400) * 1000, count:1920};
    const pixelSession = new NativeTimelineMetrics(core, {
      timestamps:dataset.footprintTimestamps, coordinates:dataset.footprintCoordinates, photos:dataset.photoTimestamps,
    });
    const results = {tsPixels: [], initialPixels: [], residentPixels: [], tsSelect: [], initialSelect: [], residentSelect: [],
      initialFitMerge: [], residentFitMerge: []};
    const measure = async (key, i, run) => {
      const start = performance.now();
      const result = await run();
      if (i) results[key].push(performance.now() - start);
      return result;
    };
    try {
      for (let i = 0; i <= repetitions; i++) {
        const start = first + i * 1000;
        const window = {...query, start:query.start + i * 1000, end:query.end + i * 1000};
        const pixels = pixelDensity && await measure('tsPixels', i,
          () => pixelDensity(dataset.footprintTimestamps, window.start, window.end, window.count).counts);
        const initialPixels = await measure('initialPixels', i, () => pixelSession.query(window));
        const residentPixels = await measure('residentPixels', i, () => service.timeline(id, window));
        assert.deepEqual(residentPixels, initialPixels);
        if (pixels) assert.deepEqual(Uint32Array.from(residentPixels), pixels);

        const oldPoints = motionInputPoints && await measure('tsSelect', i, () => motionInputPoints(dataset, start, 600));
        const initialRange = await measure('initialSelect', i, () => processNativeTrajectoryColumns(core, {
          kind:'select',timestamps:dataset.footprintTimestamps,start,duration:600,
        }));
        const residentRange = await measure('residentSelect', i, () => service.select(id, start, 600));
        assert.deepEqual(residentRange, initialRange);
        const [begin, end] = residentRange;
        const points = Array.from(dataset.footprintTimestamps.subarray(begin, end), (time, j) => ({
          timeSeconds:time / 1000, longitude:dataset.footprintCoordinates[(begin + j) * 2],
          latitude:dataset.footprintCoordinates[(begin + j) * 2 + 1],
        }));
        if (oldPoints) assert.deepEqual(points, oldPoints);

        const finish = start + 600;
        const initialFit = await measure('initialFitMerge', i, async () => {
          const packed = await fitNativeTrajectory(core, [], points, start, finish, 60);
          const result = packMotionGpsResult(unpackMotionGpsResult(packed));
          return processNativeTrajectoryColumns(core, {kind:'merge',raw:{
            timestamps:dataset.timelineTimestamps,coordinates:dataset.timelineCoordinates,altitudes:dataset.timelineAltitudes,
          },result});
        });
        const residentFit = await measure('residentFitMerge', i, () =>
          service.fit(id, start, finish, 60, [], new AbortController().signal, () => {}));
        assert.equal(residentFit.pointCount, 36_001);
        assert.deepEqual(residentFit.display, initialFit);
        await service.release(residentFit.nativeDatasetId);
      }
      console.log('resident paired / 500000 points', Object.fromEntries(
        Object.entries(results).filter(([, samples]) => samples.length).map(([key, samples]) => [key, median(samples)])));
    } finally { pixelSession.close(); }
    await service.release(id);
  } finally {
    service.close();
    fs.rmSync(folder, {recursive:true,force:true});
  }
}

async function residentFlightBench(core) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-resident-flight-'));
  const service = new NativeDatasets(core);
  const stream = fs.openSync(path.join(directory, 'flight.csv'), 'w');
  const count = 500_000, start = 1_800_000_000;
  try {
    fs.writeSync(stream, 'dataTime,longitude,latitude,stepType,elevation\n');
    for (let offset = 0; offset < count; offset += 10_000) {
      const rows = Array.from({length:10_000}, (_, i) => {
        const index = offset + i;
        return `${start + index * 10},${120 + index * .00002},30,0,${index % 100 < 20 ? 3000 + index % 17 : 30}\n`;
      });
      fs.writeSync(stream, rows.join(''));
    }
  } finally { fs.closeSync(stream); }
  try {
    const data = await service.import(path.join(directory, 'flight.csv'), null);
    const {nativeDatasetId:id,timelineCoordinates:coordinates,timelineTimestamps:times,timelineAltitudes:altitudes} = data;
    const ground = new Float64Array(count).fill(20);
    const groundFile = path.join(directory, 'ground.bin');
    fs.writeFileSync(groundFile, encodeFlightGroundSnapshot(times[0], times.at(-1), ground));
    await service.beginFlightGround(id, 1, count, times[0], times.at(-1), groundFile);
    const {detectFlight} = baselineModule('features/map/flightDetection.ts');
    const results = {typescriptMs:[], initialMs:[], residentMs:[]};
    for (let i = 0; i <= repetitions; i++) {
      let tick = performance.now();
      const previous = detectFlight?.(coordinates,times,altitudes,ground,100);
      if (i && previous) results.typescriptMs.push(performance.now() - tick);
      tick = performance.now();
      const initial = unpackFlightDetection(await detectNativeFlights(core, coordinates,times,altitudes,ground,100),
        coordinates,times,altitudes,ground,100);
      if (i) results.initialMs.push(performance.now() - tick);
      tick = performance.now();
      const resident = unpackFlightSummary(await service.classifyFlightGround(id, 1, times[0], 100, new AbortController().signal),100);
      if (i) results.residentMs.push(performance.now() - tick);
      assert.equal(resident.flyingCount,count / 5);
      assert.equal(resident.flyingCount,initial.flyingCount);
      assert.equal(resident.trips.length,initial.trips.length);
      if (previous) assert.equal(resident.flyingCount,previous.flyingCount);
    }
    console.log('resident paired flight / 500000 points', Object.fromEntries(
      Object.entries(results).filter(([, samples]) => samples.length).map(([key, samples]) => [key, median(samples)])));
  } finally {
    service.close();
    fs.rmSync(directory, {recursive:true,force:true});
  }
}

async function main() {
  const mode = process.argv[2] ?? 'all';
  assert(['all', 'csv', 'trajectory', 'timeline', 'flight', 'trajectory-columns', 'resident', 'dji'].includes(mode), 'Expected all, csv, trajectory, timeline, flight, trajectory-columns, resident or dji');
  const core = buildCore();
  if (mode === 'all' || mode === 'csv') await csvBench(core);
  if (mode === 'all' || mode === 'trajectory') await trajectoryBench(core);
  if (mode === 'all' || mode === 'timeline') await timelineBench(core);
  if (mode === 'all' || mode === 'flight') await flightBench(core);
  if (mode === 'all' || mode === 'trajectory-columns') await trajectoryColumnsBench(core);
  if (mode === 'all' || mode === 'resident') {
    await residentBench(core);
    await residentFlightBench(core);
  }
  if (mode === 'dji') await djiBench(core, process.argv[3], process.argv[4]);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
