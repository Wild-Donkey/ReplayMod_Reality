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
    throw new Error("Invalid terrain PNG");
  }
}

function queryTerrain(query: TerrainTileQuery, exchange: (payload: TerrainPayload) => Uint8Array<ArrayBuffer>, profile?: TerrainPreparationProfile): PreparedTerrainTile | Float64Array {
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
    const result = queryTerrain(data.query, payload => exchange(engine, payload),
      data.profile ? profile => { stages = profile; } : undefined);
    const transfer = result instanceof Float64Array ? result.buffer : result.numeric.buffer;
    self.postMessage({result, stages}, {transfer: [transfer]});
  } catch (error) {
    self.postMessage({error: error instanceof Error ? error.message : String(error)});
  }
};
