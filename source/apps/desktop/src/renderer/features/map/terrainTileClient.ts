import type { PreparedTerrainTile, TerrainTileQuery, TerrainTileRequest, WaterShape } from "../../../shared/terrainTiles";

type Result = PreparedTerrainTile | Float64Array;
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
  if (result instanceof Float64Array) throw new Error("地形瓦片响应类型无效");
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
