import wasmAsset from "./terrainEngine.wasm?url&inline";
import type { PreparedTerrainTile, TerrainTileQuery, WaterShape } from "../../../shared/terrainTiles";

const maximumImageBytes = 32 * 1024 * 1024;
type TerrainPreparationProfile = (stages: {
  nativeStages: number[]; exchangeMs: number; resultCopyMs: number;
}) => void;
type TerrainPayload = readonly (Float64Array | Uint8Array)[];

function encodeWater(water: readonly WaterShape[]) {
  let length = 7;
  for (const {rings} of water) {
    length += 2 + rings.length;
    for (const ring of rings) length += ring.length * 2;
    if (length > 10_000_000) throw new Error("Native terrain geometry is too large");
  }
  const values = new Float64Array(length);
  values[1] = water.length;
  let offset = 7;
  for (const {ocean, rings} of water) {
    values[offset++] = Number(ocean);
    values[offset++] = rings.length;
    for (const ring of rings) {
      values[offset++] = ring.length;
      for (const [longitude, latitude] of ring) {
        values[offset++] = longitude;
        values[offset++] = latitude;
      }
    }
  }
  return values;
}

function checkImage(image: Uint8Array) {
  if (!(image instanceof Uint8Array) || !image.length || image.length > maximumImageBytes) {
    throw new Error("地形瓦片图像大小无效");
  }
}

async function terrainPng(image: Uint8Array) {
  checkImage(image);
  const bytes = new DataView(image.buffer, image.byteOffset, image.byteLength);
  if (bytes.byteLength >= 8 && bytes.getUint32(0) === 0x89504e47 && bytes.getUint32(4) === 0x0d0a1a0a) return image;
  if (bytes.byteLength < 16 || bytes.getUint32(0) !== 0x52494646 || bytes.getUint32(8) !== 0x57454250) {
    throw new Error("地形瓦片格式无效，预期 PNG 或 WebP");
  }
  const bitmap = await createImageBitmap(new Blob([new Uint8Array(image)], {type: "image/webp"}), {
    colorSpaceConversion: "none",
    premultiplyAlpha: "none",
  });
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width > 1024 || bitmap.height > 1024) {
      throw new Error("地形 WebP 瓦片尺寸无效");
    }
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", {alpha: false});
    if (!context) throw new Error("无法创建地形瓦片解码画布");
    context.drawImage(bitmap, 0, 0);
    return new Uint8Array(await (await canvas.convertToBlob({type: "image/png"})).arrayBuffer());
  } finally {
    bitmap.close();
  }
}

function queryTerrain(query: TerrainTileQuery, exchange: (payload: TerrainPayload) => Uint8Array<ArrayBuffer>, profile?: TerrainPreparationProfile): PreparedTerrainTile | Float64Array | Uint8Array<ArrayBuffer> {
  if (query.kind === "astronomy-tile") {
    const {image, palette, tile: {z, x, y}} = query;
    checkImage(image);
    return exchange([Float64Array.of(8, image.length, palette.length / 2, z, x, y, 0), image, palette]).slice();
  }
  if (query.kind === "astronomy-frame") {
    const {width, height, columns, rows, zoom, layout, ramp, zones, grid, twilight, water, rays} = query;
    const response = exchange([Float64Array.of(9, width, height, columns, rows, zoom, rays.length / 4),
      layout, ramp, zones, grid, twilight, water, rays]);
    if (response.length !== 8 + width * height * 4) throw new Error("天文叠层尺寸无效");
    return response.slice();
  }
  if (query.kind === "astronomy-water") {
    const {width, height, viewWidth, viewHeight, rings} = query;
    const payload: (Float64Array | Uint8Array)[] = [Float64Array.of(7, width, height, viewWidth, viewHeight, rings.length, 0)];
    for (const ring of rings) payload.push(Float64Array.of(ring.length / 2), ring);
    const response = exchange(payload);
    if (response.length !== width * height) throw new Error("天文水域遮罩尺寸无效");
    return response.slice();
  }
  if (query.kind === "twilight") {
    const {columns, rows, width, height, vectors, sun, thresholds} = query;
    const response = exchange([Float64Array.of(6, columns, rows, thresholds.length, width, height, 0), sun, thresholds, vectors]);
    if (response.length !== width * height * 4) throw new Error("昼夜遮罩尺寸无效");
    return response.slice();
  }
  if (query.kind === "light-pollution") {
    checkImage(query.image);
    return exchange([Float64Array.of(4, query.image.length, query.palette.length / 2, 0, 0, 0, 0),
      query.image, query.palette]).slice();
  }
  if (query.kind === "light-pollution-exposure") {
    const {samples, target, peak} = query;
    if (!samples.length) return Float64Array.of(0);
    const response = exchange([Float64Array.of(5, samples.length, target, peak, 0, 0, 0), samples]);
    if (response.length !== Float64Array.BYTES_PER_ELEMENT) throw new Error("光污染曝光响应长度无效");
    return new Float64Array(response.slice().buffer);
  }
  if (query.kind !== "prepare") {
    const {coordinates} = query;
    if (!(coordinates instanceof Float64Array) || coordinates.length % 2 || coordinates.length > 40_000_000) {
      throw new Error("Invalid terrain sampling coordinates");
    }
    if (!coordinates.length) return new Float64Array();
    const count = coordinates.length / 2;
    let responseElements = count;
    let payload: TerrainPayload;
    if (query.kind === "sample") {
      checkImage(query.image);
      payload = [Float64Array.of(2, query.image.length, count, 0, 0, 0, 0), query.image, coordinates];
    } else {
      if (!Number.isInteger(query.zoom) || query.zoom < 0 || query.zoom > 30) throw new Error("Invalid terrain sampling zoom");
      payload = [Float64Array.of(3, query.zoom, count, 0, 0, 0, 0), coordinates];
      responseElements = count * 4;
    }
    const response = exchange(payload);
    if (response.length !== responseElements * 8) throw new Error("Invalid terrain sampling result");
    return new Float64Array(response.slice().buffer);
  }
  const {request: {image, tile, ocean, mask}, water} = query;
  checkImage(image);
  const flags = Number(ocean) + 2 * Number(mask);
  const request = Float64Array.of(1, image.length, tile.z, tile.x, tile.y, flags, Number(Boolean(profile)));
  if (water) exchange([encodeWater(water)]);
  const start = profile ? performance.now() : 0;
  const response = exchange([request, image]);
  const exchanged = profile ? performance.now() : 0;
  const headerBytes = 16;
  const header = new DataView(response.buffer, response.byteOffset, response.byteLength);
  if (response.length < headerBytes) throw new Error("Invalid native terrain tile");
  const width = header.getFloat64(0, true), height = header.getFloat64(8, true);
  const resultBytes = headerBytes + width * height * 2 * Float32Array.BYTES_PER_ELEMENT;
  const profileStages = 4;
  if (![width, height].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 1024) ||
      response.length !== resultBytes + (profile ? profileStages * 8 : 0)) throw new Error("Invalid native terrain tile");
  const buffer = response.slice(headerBytes, resultBytes).buffer;
  if (profile) profile({
    nativeStages: Array.from({length: profileStages}, (_, index) => header.getFloat64(resultBytes + index * 8, true)),
    exchangeMs: exchanged - start, resultCopyMs: performance.now() - exchanged,
  });
  return {width, height, numeric: new Float32Array(buffer)};
}

interface TerrainEngine extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  _initialize: () => void;
  terrain_request: (length: number) => number;
  terrain_evaluate: () => number;
  terrain_response: () => number;
}

let enginePromise: Promise<TerrainEngine> | undefined;
function getTerrainEngine() {
  return enginePromise ??= (async () => {
    const response = await fetch(wasmAsset);
    if (!response.ok) throw new Error("地形模块无法加载");
    const memory = () => new DataView(engine.memory.buffer);
    const unsupported = () => 52; // WASI ENOSYS
    const {instance} = await WebAssembly.instantiate(await response.arrayBuffer(), {
      wasi_snapshot_preview1: {
        environ_get: () => 0,
        environ_sizes_get: (count: number, length: number) => {
          memory().setUint32(count, 0, true);
          memory().setUint32(length, 0, true);
          return 0;
        },
        fd_close: unsupported,
        fd_fdstat_get: unsupported,
        fd_prestat_get: unsupported,
        fd_prestat_dir_name: unsupported,
        fd_read: unsupported,
        fd_seek: unsupported,
        fd_write: unsupported,
        proc_exit: (code: number) => { throw new Error(`地形模块退出 (${code})`); },
        random_get: (address: number, length: number) => {
          const bytes = new Uint8Array(engine.memory.buffer, address, length);
          for (let i = 0; i < length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
          return 0;
        },
        clock_time_get: (_clock: number, _precision: bigint, address: number) => {
          memory().setBigUint64(address, BigInt(Math.floor(performance.now() * 1e6)), true);
          return 0;
        },
      },
    });
    const engine = instance.exports as TerrainEngine;
    engine._initialize();
    return engine;
  })();
}

function exchange(engine: TerrainEngine, payload: TerrainPayload) {
  const length = payload.reduce((total, part) => total + part.byteLength, 0);
  let offset = engine.terrain_request(length);
  const memory = new Uint8Array(engine.memory.buffer);
  for (const part of payload) {
    memory.set(new Uint8Array(part.buffer, part.byteOffset, part.byteLength), offset);
    offset += part.byteLength;
  }
  const lengthWithStatus = engine.terrain_evaluate();
  if (!lengthWithStatus) throw new Error("地形模块无法处理请求");
  const start = engine.terrain_response();
  return new Uint8Array(engine.memory.buffer, start, lengthWithStatus - 1);
}

self.onmessage = async ({data}: MessageEvent<{query: TerrainTileQuery; profile?: boolean}>) => {
  try {
    const engine = await getTerrainEngine();
    let stages;
    const query = data.query.kind === "prepare"
      ? {...data.query, request: {...data.query.request, image: await terrainPng(data.query.request.image)}}
      : data.query.kind === "sample" ? {...data.query, image: await terrainPng(data.query.image)} : data.query;
    const result = queryTerrain(query, payload => exchange(engine, payload),
      data.profile ? profile => { stages = profile; } : undefined);
    const transfer = ArrayBuffer.isView(result) ? result.buffer : result.numeric.buffer;
    self.postMessage({result, stages}, {transfer: [transfer]});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const tile = data.query.kind === "prepare" ? data.query.request.tile : undefined;
    self.postMessage({error: tile ? `地形瓦片 ${tile.z}/${tile.x}/${tile.y}：${message}` : message});
  }
};
