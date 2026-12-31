const fs = require('node:fs');
const assert = require('node:assert/strict');
const ts = require('typescript');
const vm = require('node:vm');
const gestureExports = {};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/renderer/features/timeline/gestures.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText, { exports: gestureExports });
const { timelineWheelRange, fitTimelineRange, centerTimelineRange } = gestureExports;
const bounds = [0, 10000];
assert.deepEqual(Array.from(fitTimelineRange(bounds, [1500, 2500], 0)), [1500, 2500]);
assert.deepEqual(Array.from(fitTimelineRange(bounds, [1500, 2500], 500)), [1000, 2000]);
assert.deepEqual(Array.from(fitTimelineRange(bounds, [500, 2500], 1000)), [0, 1500]);
assert.equal(fitTimelineRange(bounds, [500, 500], 0), bounds);
assert.equal(fitTimelineRange(bounds, null, 0), bounds);
assert.deepEqual(Array.from(centerTimelineRange([100, 1100], 5000)), [4500, 5500]);
assert.deepEqual(Array.from(centerTimelineRange(bounds, 0)), [-5000, 5000]);
const gesture = (deltaX, deltaY, ctrlKey = false, deltaMode = 0) => ({ deltaX, deltaY, ctrlKey, deltaMode });
const pan = timelineWheelRange([1000, 2000], [0, 10000], gesture(100, 1), 1000, 100, .5);
assert.equal(pan[0], 1100); assert.equal(pan[1], 2100);
const zoomed = timelineWheelRange([1000, 2000], [0, 10000], gesture(0, -100), 1000, 100, .25);
assert.ok(Math.abs((zoomed[1] - zoomed[0]) / 1000 - Math.exp(-.4)) < 1e-12);
assert.ok(Math.abs(zoomed[0] + (zoomed[1] - zoomed[0]) * .25 - 1250) < 1e-10);
const pinch = timelineWheelRange([1000, 2000], [0, 10000], gesture(1000, -100, true), 1000, 100, .25);
assert.equal(JSON.stringify(pinch), JSON.stringify(zoomed));
const line = timelineWheelRange([1000, 2000], [0, 10000], gesture(0, -1, false, 1), 1000, 100, .25);
const pixels = timelineWheelRange([1000, 2000], [0, 10000], gesture(0, -40), 1000, 100, .25);
assert.equal(JSON.stringify(line), JSON.stringify(pixels));
const bounded = timelineWheelRange([1000, 2000], [0, 10000], gesture(0, 1e9), 1000, 100, .5);
assert.equal(bounded[0], 0); assert.equal(bounded[1], 10000);
const tiny = timelineWheelRange([1000, 2000], [0, 10000], gesture(0, -1e9), 1000, 100, .5);
assert.equal(tiny[1] - tiny[0], 1);
console.log('Timeline gestures passed: horizontal pan, doubled vertical zoom, pinch, pointer anchoring, wheel units and bounds.');

require('../load-typescript.cjs');
const {buildCore} = require('../../scripts/native/build-core.cjs');
const {NativeTimelineMetrics} = require('../../apps/desktop/src/main/nativeTimelineMetrics.ts');

async function checkNativeMetrics() {
  const core = buildCore();
  const session = (times, coordinates) => new NativeTimelineMetrics(core,
    {timestamps:Float64Array.from(times),coordinates:Float64Array.from(coordinates),photos:new Float64Array()});
  const speed = async (job, time, operation='rawSpeed') => (await job.query({operation,start:time,end:time,count:0}))[0];

  for (const times of [[0,1000,2000,3000],[0,100,60_000,65_000]]) {
    const job = session(times,[0,0,.001,0,.001,0,.002,0]);
    try {
      assert.ok(await speed(job,times[1]-.001)>0);
      assert.equal(await speed(job,times[1]),0);
      assert.equal(await speed(job,(times[1]+times[2])/2,'speed'),0);
      assert.ok(await speed(job,times[2])>0);
      assert.ok(Number.isNaN(await speed(job,-1)));
    } finally {job.close();}
  }
  const stop = session([0,1000,2000,3000],[0,0,.001,0,.001,0,.002,0]);
  try {
    const frames = await stop.query({operation:'mapFrameMetrics',start:0,end:0,count:6,
      times:Float64Array.of(875,999.999,1000,1999.999,2000,2000.001)});
    assert.equal(frames.length,24);
    assert.ok(frames[3]>0);
    assert.ok(frames[7]>0 && frames[7]<.01);
    assert.equal(frames[11],0);
    assert.ok(Math.abs(frames[19]-frames[15])<.01);
    assert.ok(Math.abs(frames[23]-frames[19])<.01);
  } finally {stop.close();}

  const crossing = session([0,1000],[179.999,0,-179.999,0]);
  try { assert.ok(Math.abs(await speed(crossing,500)-800.6034)<.02); }
  finally {crossing.close();}

  const gap = session([0,1000,3_601_000,3_602_000],[0,0,10,20,10.001,20,30,40]);
  const twice = session([1000,7_201_000],[10,20,10.001,20]);
  try {
    const inside = await speed(gap,3000);
    assert.ok(inside<1);
    assert.equal(inside,await speed(gap,2_000_000));
    assert.ok(Math.abs(inside/2-await speed(twice,3_601_000))<1e-10);
  } finally { gap.close(); twice.close(); }

  const varying = session([0,6000,12000,18000],[0,0,.0006,0,.0018,0,.003,0]);
  try {
    const rawJump = Math.abs(await speed(varying,6001)-await speed(varying,5999));
    const filtered = Math.abs(await speed(varying,6001,'speed')-await speed(varying,5999,'speed'));
    assert.ok(rawJump>30 && filtered<rawJump*.01);
    const first = await varying.query({operation:'speed',start:0,end:12000,count:40});
    const second = await varying.query({operation:'speed',start:3000,end:9000,count:200});
    assert.equal(first[20],second[100]);
  } finally {varying.close();}

  const points = [-1,0,0,9,10,20,20,20,39,40,41];
  const histogram = session(points,new Array(points.length*2).fill(0));
  try {
    assert.deepEqual(Array.from(await histogram.query({operation:'footprintPixels',start:0,end:40,count:4})),[3,1,3,2]);
    assert.deepEqual(Array.from(await histogram.query({operation:'photoPixels',start:0,end:40,count:4})),[0,0,0,0]);
  } finally {histogram.close();}
  console.log('Native timeline passed stops, dateline, gaps, smoothing, zoom invariance and exact histogram bins.');
}
checkNativeMetrics().catch(error => {console.error(error);process.exitCode=1;});
