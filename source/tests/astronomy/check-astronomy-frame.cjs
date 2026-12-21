const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {WASI} = require("node:wasi");
const {crc32, deflateSync} = require("node:zlib");

function atlasFixture() {
  const chunk = (tag, payload) => {
    const data = Buffer.concat([Buffer.from(tag), payload]);
    const length = Buffer.alloc(4), checksum = Buffer.alloc(4);
    length.writeUInt32BE(payload.length);
    checksum.writeUInt32BE(crc32(data));
    return Buffer.concat([length, data, checksum]);
  };
  const header = Buffer.from([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function main() {
  const file = path.resolve(__dirname, "../../apps/desktop/src/renderer/features/map/terrainEngine.wasm");
  const wasi = new WASI({version: "preview1", args: [], env: {}});
  const {instance} = await WebAssembly.instantiate(fs.readFileSync(file), wasi.getImportObject());
  wasi.initialize(instance);
  const engine = instance.exports;
  const run = (...parts) => {
    const input = Buffer.concat(parts.map(array => Buffer.from(array.buffer, array.byteOffset, array.byteLength)));
    const offset = engine.terrain_request(input.length);
    new Uint8Array(engine.memory.buffer, offset, input.length).set(input);
    const size = engine.terrain_evaluate();
    assert(size, "C++ astronomy request succeeded");
    return Buffer.from(new Uint8Array(engine.memory.buffer, engine.terrain_response(), size - 1));
  };
  const double = Float64Array.of.bind(Float64Array);
  const ramp = Float64Array.from({length: 256}, (_, code) => code / 255);
  const zones = double(224, 85, 45, 15, 150, 120);
  const mercator = double(0, .25, 1, .25, 0, .65, 1, .65);
  const header = double(9, 2, 2, 1, 1, 0, 0);
  const sky = Uint8Array.of(255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 0);
  const water = Uint8Array.of(0, 255, 0, 0);
  const frame = (opacity = 1) => run(header, double(opacity, 1, 1, -1, -1), ramp, zones, mercator, sky, water);
  const offline = frame();
  assert.deepEqual([...offline.subarray(8, 16)], [150, 150, 150, 255, 120, 120, 120, 255]);
  assert.deepEqual([...offline.subarray(20)], [0, 0, 0, 0], "offline night preserves the basemap");

  const png = atlasFixture();
  run(double(8, png.length, 2, 0, 0, 0, 0), png, double(0, 0, 0xff0000, 224));
  const online = frame();
  assert.deepEqual([...online.subarray(16)], [15, 15, 15, 255, 224, 224, 224, 255],
    "twilight lights darker rural pixels, and city brightness remains visible at night");
  assert(Math.abs(online.readDoubleLE() - .7) < 1e-10, "the P99 exposure includes the city");
  const blended = frame(.65);
  assert.deepEqual([11, 15, 19, 23].map(offset => blended[offset]), [166, 166, 166, 166],
    "daylight, twilight, and atlas pixels leave the enabled map layers visible");

  const rays = run(double(9, 20, 20, 1, 1, 0, 1), double(.65, 1, 1, 5.5, 10.5),
    ramp, zones, mercator, new Uint8Array(1600), new Uint8Array(400), double(19.5, 10.5, 0xffca6a, 1));
  const pixel = (x, y) => [...rays.subarray(8 + 4 * (20 * y + x), 12 + 4 * (20 * y + x))];
  assert.deepEqual(pixel(5, 10), [255, 255, 255, 255]);
  assert.deepEqual(pixel(15, 10), [255, 202, 106, 255]);
  assert.equal(pixel(15, 2)[3], 166, "off-ray pixels preserve the atlas layer's terrain blend");
  const separate = run(double(10, 20, 20, 1, 1, 0, 1), double(.65, 1, 1, 5.5, 10.5),
    ramp, zones, mercator, new Uint8Array(1600), new Uint8Array(400), double(19.5, 10.5, 0xffca6a, 1));
  assert.equal(separate.length, 8 + 3200);
  const layeredPixel = (plane, x, y) => {
    const offset = 8 + plane * 1600 + 4 * (20 * y + x);
    return [...separate.subarray(offset, offset + 4)];
  };
  assert.deepEqual(layeredPixel(0, 15, 10), pixel(15, 2), "The sky contains no foreground rays");
  assert.deepEqual(layeredPixel(1, 5, 10), pixel(5, 10), "The observer stays on the foreground canvas");
  assert.deepEqual(layeredPixel(1, 15, 10), pixel(15, 10), "The ray retains its original color");
  assert.deepEqual(layeredPixel(1, 15, 2), [0, 0, 0, 0], "Foreground stays transparent off the ray");
  const noObserver = run(double(10, 2, 2, 1, 1, 0, 0), double(1, 1, 1, -1, -1), ramp, zones, mercator, sky, water);
  assert.deepEqual(noObserver, frame(), "Without an observer, only return the sky plane");
  console.log("C++ astronomy raster passed: offline night, coastal daylight, twilight, atlas brightness, exposure and direction pixels.");
}

main().catch(error => { console.error(error); process.exitCode = 1; });
