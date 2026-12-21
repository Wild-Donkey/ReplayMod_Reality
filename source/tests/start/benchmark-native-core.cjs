const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { buildCore } = require('../../scripts/native/build-core.cjs');

require('../load-typescript.cjs');
const { NativeDatasets, encodeFlightGroundSnapshot } = require('../../apps/desktop/src/main/nativeDatasets.ts');
const { detectNativeFlights } = require('../../apps/desktop/src/main/nativeFlightDetection.ts');
const { unpackFlightSummary } = require('../../apps/desktop/src/shared/flightDetection.ts');
const { processNativeTrajectoryColumns } = require('../../apps/desktop/src/main/nativeTrajectoryColumns.ts');
const { NativeTimelineMetrics } = require("../../apps/desktop/src/main/nativeTimelineMetrics.ts");
const { fitNativeTrajectory } = require('../../apps/desktop/src/main/nativeTrajectoryFit.ts');
const { extractDjiOrientation } = require('../../packages/media/src/dji.ts');
const { packMotionGpsResult, unpackMotionGpsResult } = require('../../apps/desktop/src/shared/motionGpsWire.ts');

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
  const service = new NativeDatasets(core);
  try {
    const small = path.resolve(__dirname, '../../../RawData/footprint/Example_footprint.csv');
    const medium = fixture(directory, '100k.csv', 100_000);
    const large = fixture(directory, '500k.csv', 500_000);
    const photos = fixture(directory, 'photos.csv', 100_000);
    for (const [label, footprint, photo] of [
      ['example', small, null], ['100k', medium, null], ['500k', large, null], ['500k + 100k photos', large, photos],
    ]) {
      const result = await measureNative(async () => {
        const dataset = await service.import(footprint, photo);
        await service.release(dataset.nativeDatasetId);
        return dataset;
      });
      console.log(label, result);
    }
  } finally {
    service.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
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
  const service = new NativeDatasets(core);
  const dataset = await service.import(csv, null).finally(() => service.close());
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
  const queries = [['speed', 3840], ['density', 3840], ['footprintPixels', 1920]];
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
      for (const [operation, samples] of queries) {
        const native = [];
        for (let i = 0; i <= repetitions; i++) {
          const a = start + (i * .75 + .0001) * window;
          const time = performance.now();
          await session.query({operation, start: a, end: a + window, count: samples, bandwidth: 60_000});
          if (i) native.push(performance.now() - time);
        }
        console.log(operation, {window, nativeMs: median(native)});
      }
    }
  } finally { session.close(); }
}

async function measure(label, run, validate) {
  const samples = [];
  for (let i = 0; i <= repetitions; i++) {
    const start = performance.now();
    const result = await run();
    if (i) samples.push(performance.now() - start);
    validate(result);
  }
  console.log(label, {nativeMs: median(samples)});
}

async function flightBench(core) {
  for (const count of [20_000, 500_000]) {
    const times = Float64Array.from({length: count}, (_, i) => 1_800_000_000_000 + i * 10_000);
    const coordinates = Float64Array.from({length: count * 2}, (_, i) => i % 2 ? 30 : 120 + i * .00001);
    const ground = new Float64Array(count).fill(20);
    const altitudes = Float64Array.from({length: count}, (_, i) => i % 100 < 20 ? 3000 + i % 17 : 30);
    const native = async () => unpackFlightSummary(await detectNativeFlights(core, coordinates, times, altitudes, ground, 100), 100);
    await measure(`flight / ${count} points`, native, result => {
      assert.equal(result.flyingCount, count / 5);
    });
  }
}

async function trajectoryColumnsBench(core) {
  const count = 500_000, start = 1_800_000_000, clipStart = start + 10_000, duration = 600;
  const timestamps = Float64Array.from({length: count}, (_, i) => (start + i) * 1000);
  const coordinates = Float64Array.from({length: 2 * count}, (_, i) => i % 2 ? 30 : 120 + i * 1e-6);
  const altitudes = timestamps.map((_, i) => i % 100);
  await measure('trajectory selection / 500000 source points, 10 min',
    () => processNativeTrajectoryColumns(core, {kind: 'select', timestamps, start: clipStart, duration}),
    ([first, last]) => assert(last - first > duration));
  const points = Array.from({length: duration * 60 + 1}, (_, i) => ({
    timeSeconds: clipStart + i / 60, longitude: 120 + i * 1e-7, latitude: 30,
  }));
  const result = {points, contextPoints: [], videoStartSeconds: clipStart, videoEndSeconds: clipStart + duration};
  await measure('trajectory merge / 500000 source points, 36001 fitted points',
    () => processNativeTrajectoryColumns(core, {
      kind: 'merge', raw: {timestamps, coordinates, altitudes}, result: packMotionGpsResult(result),
    }),
    merged => assert.equal(merged.processed.timestamps.length, points.length));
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
    const query = {operation:'footprintPixels', start:first * 1000, end:(first + 86_400) * 1000, count:1920};
    await measure('resident footprint pixels / 500000 points', () => service.timeline(id, query),
      counts => assert.equal(counts.length, query.count));

    const fit = [];
    for (let i = 0; i <= repetitions; i++) {
      const start = first + i * 1000;
      const tick = performance.now();
      const result = await service.fit(id, start, start + 600, 60, [], new AbortController().signal, () => {});
      if (i) fit.push(performance.now() - tick);
      assert.equal(result.pointCount, 36_001);
      await service.release(result.nativeDatasetId);
    }
    console.log('resident fit and merge / 500000 points', {nativeMs: median(fit)});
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
    const {nativeDatasetId:id,timelineTimestamps:times} = data;
    const ground = new Float64Array(count).fill(20);
    const groundFile = path.join(directory, 'ground.bin');
    fs.writeFileSync(groundFile, encodeFlightGroundSnapshot(times[0], times.at(-1), ground));
    await service.beginFlightGround(id, 1, count, times[0], times.at(-1), groundFile);
    await measure('resident flight / 500000 points',
      async () => unpackFlightSummary(await service.classifyFlightGround(id, 1, times[0], 100, new AbortController().signal), 100),
      result => assert.equal(result.flyingCount, count / 5));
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
