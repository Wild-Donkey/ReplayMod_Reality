import type { PreparedTerrainTile, TerrainTileQuery, TerrainTileRequest, WaterShape } from "../../../shared/terrainTiles";

type Result = PreparedTerrainTile | Float64Array | Uint8Array<ArrayBuffer>;
interface Job {
  query: TerrainTileQuery;
  finish: (result: Result) => void;
  reject: (error: unknown) => void;
}
interface Slot {
  busy: boolean;
  water?: readonly WaterShape[];
  worker?: Worker;
}

const slot: Slot = {busy: false};
const queued: Job[] = [];

function requestTile(query: TerrainTileQuery, signal: AbortSignal) {
  return new Promise<Result>((resolve, reject) => {
    signal.throwIfAborted();
    const cleanup = () => signal.removeEventListener("abort", cancel);
    const cancel = () => {
      const index = queued.indexOf(job);
      if (index >= 0) queued.splice(index, 1);
      job.reject(signal.reason);
    };
    const job: Job = {
      query,
      finish: result => { cleanup(); resolve(result); },
      reject: error => { cleanup(); reject(error); },
    };
    signal.addEventListener("abort", cancel, {once: true});
    queued.push(job);
    dispatch();
  });
}

function dispatch() {
  if (slot.busy) return;
  const job = queued.shift();
  if (!job) return;
  slot.busy = true;
  void run(job);
}

function execute(worker: Worker, query: TerrainTileQuery) {
  return new Promise<Result>((resolve, reject) => {
    const cleanup = () => {
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
    };
    worker.onmessage = ({data}: MessageEvent<{result?: Result; error?: string}>) => {
      cleanup();
      if (data.result) resolve(data.result);
      else reject(new Error(data.error ?? "无效的地形处理结果"));
    };
    const terminate = () => {
      cleanup();
      worker.terminate();
      slot.worker = undefined;
      reject(new Error("地形处理线程已停止"));
    };
    worker.onerror = terminate;
    worker.onmessageerror = terminate;
    try { worker.postMessage({query}); }
    catch (error) { cleanup(); reject(error); }
  });
}

async function run(job: Job) {
  try {
    if (!slot.worker) {
      const {default: TerrainWorker} = await import("./terrainTileWorker.ts?worker&inline");
      slot.worker = new TerrainWorker();
    }
    const worker = slot.worker;
    const query = job.query;
    const result = await execute(worker, query.kind === "prepare" && query.water === slot.water
      ? {...query, water: undefined} : query);
    if (query.kind === "prepare" && query.water) slot.water = query.water;
    job.finish(result);
  } catch (error) {
    slot.water = undefined;
    job.reject(error);
  } finally {
    slot.busy = false;
    dispatch();
  }
}

export async function prepareTerrainTileInBackground(request: TerrainTileRequest, water: readonly WaterShape[] | undefined, signal: AbortSignal) {
  const result = await requestTile({kind: "prepare", request, water}, signal);
  if (ArrayBuffer.isView(result)) throw new Error("地形瓦片响应类型无效");
  return result;
}

export async function sampleTerrainTileInBackground(image: Uint8Array, coordinates: Float64Array, signal: AbortSignal) {
  const result = await requestTile({kind: "sample", image, coordinates}, signal);
  if (!(result instanceof Float64Array)) throw new Error("地形采样响应类型无效");
  return result;
}


export async function locateTerrainSamples(zoom: number, coordinates: Float64Array, signal: AbortSignal) {
  const result = await requestTile({kind: "locate", zoom, coordinates}, signal);
  if (!(result instanceof Float64Array) || result.length !== coordinates.length * 2) {
    throw new Error("地形采样瓦片坐标无效");
  }
  return result;
}

export async function prepareLightPollutionTile(image: Uint8Array, palette: Float64Array, signal: AbortSignal) {
  const result = await requestTile({kind: "light-pollution", image, palette}, signal);
  if (!(result instanceof Uint8Array)) throw new Error("光污染瓦片响应类型无效");
  return result;
}

export async function measureLightPollutionExposure(samples: Uint8Array, target: number, peak: number, signal: AbortSignal) {
  const result = await requestTile({kind: "light-pollution-exposure", samples, target, peak}, signal);
  if (!(result instanceof Float64Array) || result.length !== 1 || !Number.isFinite(result[0]) || result[0] < 0) {
    throw new Error("光污染曝光响应无效");
  }
  return result[0] || null;
}

export async function renderTwilightMask(query: Extract<TerrainTileQuery, {kind: "twilight"}>, signal: AbortSignal) {
  const result = await requestTile(query, signal);
  if (!(result instanceof Uint8Array)) throw new Error("昼夜遮罩响应无效");
  return result;
}

export async function renderAstronomyWaterMask(query: Extract<TerrainTileQuery, {kind: "astronomy-water"}>, signal: AbortSignal) {
  const result = await requestTile(query, signal);
  if (!(result instanceof Uint8Array)) throw new Error("天文水域遮罩响应无效");
  return result;
}

export async function cacheAstronomyTile(query: Extract<TerrainTileQuery, {kind: "astronomy-tile"}>, signal: AbortSignal) {
  await requestTile(query, signal);
}

export async function renderAstronomyFrame(query: Extract<TerrainTileQuery, {kind: "astronomy-frame"}>, signal: AbortSignal) {
  const result = await requestTile(query, signal);
  if (!(result instanceof Uint8Array) || result.length !== 8 + query.width * query.height * 4) {
    throw new Error("天文叠层响应无效");
  }
  return {
    exposure: new DataView(result.buffer, result.byteOffset, 8).getFloat64(0, true),
    pixels: new Uint8ClampedArray(result.buffer, result.byteOffset + 8, result.length - 8),
  };
}
