const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const path = require('node:path');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');

const size = 128;
const style = {version: 8, sources: {},
  layers: [{id: 'background', type: 'background', paint: {'background-color': '#1e1e1e'}}]};
const executable = path.resolve(__dirname, '../../native/build/interactive-map-mac');

function referencePixel(count, exposureScale = 1) {
  const exposed = Math.min(count, 1) + Math.max(0, count - 1) * exposureScale;
  const intensity = (2 / Math.PI) * Math.atan(exposed * Math.tan(.2 * Math.PI / 2));
  const t = Math.max(0, (intensity - .72) / .28);
  const highlight = t * t * (3 - 2 * t);
  return [70, 225, 135].map(channel => Math.round(30 * (1 - intensity) + (channel + (255 - channel) * highlight) * intensity));
}

async function check(scale) {
  const physicalSize = size * scale;
  const frameBytes = physicalSize * physicalSize * 4;
  const child = spawn(executable, ['--interactive-map', String(size), String(size), String(scale)], {
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'], timeout: 15000,
  });
  const closed = once(child, 'close');
  const metadata = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const pixels = child.stdio[3][Symbol.asyncIterator]();
  let buffered = Buffer.alloc(0);
  let lastFrame = 0;
  const pixel = (frame, x = 64, y = 64) => {
    const offset = (y * scale * physicalSize + x * scale) * 4;
    return frame.subarray(offset, offset + 3);
  };
  const nearColor = (pixel, expected, tolerance = 2) => expected.every((channel, i) => Math.abs(channel - pixel[i]) <= tolerance);
  async function waitForFrame(matches, description) {
    const deadline = Date.now() + 3500;
    let lastPixel;
    do {
      child.stdin.write('poll\n');
      const line = await metadata.next();
      assert(!line.done, 'Native renderer exited before returning a frame');
      const {frame, width, height} = JSON.parse(line.value);
      if (frame !== null) {
        assert.equal(width, physicalSize);
        assert.equal(height, physicalSize);
        assert(frame > lastFrame, 'Every delivered frame needs a new acknowledgement ID');
        lastFrame = frame;
        while (buffered.length < frameBytes) {
          const chunk = await pixels.next();
          assert(!chunk.done, 'Native renderer did not return all RGBA pixels');
          buffered = Buffer.concat([buffered, chunk.value]);
        }
        const image = buffered.subarray(0, frameBytes);
        buffered = buffered.subarray(frameBytes);
        lastPixel = [...pixel(image)];
        if (matches(image)) return;
      }
      await delay(25);
    } while (Date.now() < deadline);
    assert.fail(`Missing ${description}; last center RGB: ${lastPixel}`);
  }

  function submit(geometry, zoom) {
    child.stdin.write(`footprints ${JSON.stringify(geometry)}\ncamera 0 0 ${zoom} 0 0\n`);
  }

  try {
    child.stdin.write(`${JSON.stringify(style)}\n`);
    const points = count => ({type: 'MultiPoint', coordinates: Array.from({length: count}, () => [0, 0])});
    submit(points(1), 14);
    await waitForFrame(image => nearColor(pixel(image), referencePixel(1)), 'single-point tint');

    submit(points(16), 14);
    await waitForFrame(image => nearColor(pixel(image), referencePixel(16)), 'unmetered overlap');
    await waitForFrame(image => nearColor(pixel(image), referencePixel(16, .25)), 'settled exposure at the same camera');

    submit({type: 'MultiLineString', coordinates: [[[-.08, 0], [-.02, 0]], [[.02, 0], [.08, 0]]]}, 9);
    const isGreen = ([r, g, b]) => g > b + 8 && g > r + 15;
    await waitForFrame(image => isGreen(pixel(image, 30)) && isGreen(pixel(image, 98)) &&
      nearColor(pixel(image), [30, 30, 30], 0), 'two mint strokes with an unchanged gap');

    submit(points(0), 9);
    await waitForFrame(image => [30, 64, 98].every(x => nearColor(pixel(image, x), [30, 30, 30], 0)), 'cleared trajectory');
    console.log(`${scale}x Metal trajectory pixels match the WebGL density curve, exposure, segment gaps and visibility.`);
  } finally {
    child.stdin.end();
    assert.equal((await closed)[0], 0, 'Native renderer failed');
  }
}

check(1).then(() => check(2)).catch(error => { console.error(error); process.exitCode = 1; });
