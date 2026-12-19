import { RawTerrain } from "./RawTerrain";
import type { TerrainAppearance } from "./terrainExposure";
import maplibregl from "maplibre-gl";
import { updateWaterOpacity } from "./water";
import { TerrainWaterShapes } from "./terrainWaterMask";
import { locateTerrainSamples, prepareTerrainTileInBackground, sampleTerrainTileInBackground } from "./terrainTileClient";
import type { MapCoordinate } from "../../../../../../packages/data/src";
import { loadMapBytes } from "../../shared/mapResource";
import {elevationTileJSON} from "../../../shared/elevationSource";

export type TerrainProfilePoint = [number, number, number];

type Session = { map: maplibregl.Map; signal: AbortSignal; water: TerrainWaterShapes; raw: RawTerrain; scheduleOnly: boolean };
const sessions = new Map<string, Session>();
let sequence = 0;
const tileAcknowledgement = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII=";

async function loadTerrainBytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, {signal});
  if (!response.ok) throw new Error(`地形服务返回 HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

// Cache raw DEM resources through the normal disk cache. View-dependent colors
// belong in a GPU color ramp, never in a persistent precolored tile cache.
async function loadElevationDEM(request: {url: string}, controller: {signal: AbortSignal}) {
  const url = new URL(request.url.replace(/^elevation-dem:/, "https:"));
  const session = sessions.get(url.searchParams.get("replayElevation") ?? "");
  url.searchParams.delete("replayElevation");
  if (!session) throw new DOMException("Terrain session closed", "AbortError");
  const signal = AbortSignal.any([controller.signal, session.signal]);
  const match = url.pathname.match(/\/tiles\/(terrain-rgb-v2|ocean-rgb)\/(\d+)\/(\d+)\/(\d+)/);
  if (!match) throw new Error("Invalid elevation tile URL");
  const bytes = await loadTerrainBytes(url.href, signal);
  signal.throwIfAborted();
  const tile = {z: +match[2], x: +match[3], y: +match[4]};
  const ocean = match[1] === "ocean-rgb";
  const mask = !ocean || Math.floor(session.map.getZoom()) <= tile.z;
  const water = mask ? await session.water.current(signal) : undefined;
  const {width, height, numeric} = await prepareTerrainTileInBackground({
    image: bytes, tile, ocean, mask: Boolean(water),
  }, water, signal);
  signal.throwIfAborted();
  session.raw.addTile({
    ...tile, ocean, width, height, numeric,
    reload: async () => { await loadElevationDEM(request, {signal: session.signal}); },
  });
  // The export's invisible DEM layer only schedules tiles. The actual
  // elevations are queued in RawTerrain, so MapLibre can decode a 2×2 PNG.
  if (session.scheduleOnly) return {data: Uint8Array.from(atob(tileAcknowledgement), byte => byte.charCodeAt(0)).buffer};
  return {data: bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer};
}
maplibregl.addProtocol("elevation-dem",loadElevationDEM);

export async function loadTerrainMetadata(apiKey: string, signal: AbortSignal): Promise<{tileUrl:string;zoom:number}> {
  const metadata = await loadTerrainTileJSON("terrain-rgb-v2", apiKey, signal);
  return {tileUrl:metadata.tiles[0],zoom:Math.min(12,metadata.maxzoom??12)};
}

async function loadTerrainTileJSON(dataset: "terrain-rgb-v2" | "ocean-rgb", apiKey: string, signal: AbortSignal) {
  const url = elevationTileJSON(dataset, apiKey);
  try {
    const bytes = await (window.replaymod ? loadMapBytes(url, signal) : loadTerrainBytes(url, signal));
    signal.throwIfAborted();
    const metadata = JSON.parse(new TextDecoder().decode(bytes)) as {
      tiles: string[]; minzoom?: number; maxzoom?: number; attribution?: string;
    };
    if (!metadata.tiles?.length) throw new Error("地形服务未返回图块地址");
    return metadata;
  } catch (cause) {
    signal.throwIfAborted();
    const detail = cause instanceof Error ? cause.message.replaceAll(url, `${new URL(url).origin}${new URL(url).pathname}`) : String(cause);
    throw new Error(`读取地形图块索引 ${dataset}/tiles.json 失败。 ${detail}`, {cause});
  }
}

/**
 * 采样每个坐标正下方的裸地高程（米，EGM96 海拔），与输入坐标逐一对齐。
 * 同一 z12 图块只下载解码一次；点数量不受剖面图 500 点上限约束，供全量
 * 打点筛查使用。
 */
export async function sampleGroundElevations(
  coordinates: readonly MapCoordinate[],
  apiKey: string,
  signal: AbortSignal,
  onTileProgress?: (completed: number, total: number) => void,
): Promise<Float64Array> {
  const elevations=new Float64Array(coordinates.length);
  if (coordinates.length === 0) return elevations;
  const {tileUrl,zoom}=await loadTerrainMetadata(apiKey,signal);
  const positions = new Float64Array(coordinates.length * 2);
  coordinates.forEach(([longitude, latitude], index) => {
    positions[index * 2] = longitude;
    positions[index * 2 + 1] = latitude;
  });
  const targets = await locateTerrainSamples(zoom, positions, signal);
  const groups = new Map<string, {url: string; points: Array<{index: number; u: number; v: number}>}>();
  for (let index = 0; index < coordinates.length; index++) {
    const offset = index * 4;
    const x = targets[offset], y = targets[offset + 1];
    const key = `${x}/${y}`;
    let group = groups.get(key);
    if (!group) {
      group = {url: tileUrl.replace("{z}", String(zoom)).replace("{x}", String(x)).replace("{y}", String(y)), points: []};
      groups.set(key, group);
    }
    group.points.push({index, u: targets[offset + 2], v: targets[offset + 3]});
  }
  const unique=[...groups.values()];
  let completedTiles=0;
  onTileProgress?.(0,unique.length);
  // 先完成全部点的图块规划与去重，再小批量预取。每张图块解码后
  // 立即分发给其覆盖的所有点并释放像素，避免数千个 bitmap 同时驻留。
  for(let start=0;start<unique.length;start+=16){
    signal.throwIfAborted();
    const batch=unique.slice(start,start+16);
    const bytesList = await Promise.all(batch.map(group => loadTerrainBytes(group.url, signal)));
    await Promise.all(batch.map(async (group, offset) => {
      signal.throwIfAborted();
      const positions = new Float64Array(group.points.length * 2);
      group.points.forEach(({u, v}, index) => { positions[index * 2] = u; positions[index * 2 + 1] = v; });
      const sampled = await sampleTerrainTileInBackground(bytesList[offset], positions, signal);
      signal.throwIfAborted();
      group.points.forEach(({index}, offset) => { elevations[index] = sampled[offset]; });
      completedTiles++;
      onTileProgress?.(completedTiles, unique.length);
    }));
  }
  return elevations;
}

export async function sampleTerrainProfile(coordinates: readonly MapCoordinate[], apiKey: string, signal: AbortSignal): Promise<TerrainProfilePoint[]> {
  if (coordinates.length === 0) return [];
  const sampleCount = Math.min(500, coordinates.length);
  const indexes = Array.from({length:sampleCount},(_,index)=>Math.round(index*(coordinates.length-1)/Math.max(1,sampleCount-1)));
  const selected = indexes.map(index=>coordinates[index]);
  const elevations = await sampleGroundElevations(selected,apiKey,signal);
  return indexes.map((index,sampleIndex)=>[coordinates[index][0],coordinates[index][1],elevations[sampleIndex]]);
}

export class TerrainGPUError extends Error {}

const terrainSources = ["elevation-glass", "ocean-elevation-glass"] as const;

export async function addElevationGlass(map: maplibregl.Map, apiKey: string, signal: AbortSignal, onAppearance?: (appearance: TerrainAppearance | null) => void, onRaw?: (raw:RawTerrain|null)=>void, sdrOutput = false) {
  if (signal.aborted) return;
  const id = String(++sequence);
  const gpu = new AbortController();
  const terrainSignal = AbortSignal.any([signal, gpu.signal]);
  const onFailure = () => {
    const error = new TerrainGPUError("GPU 地形渲染已停止");
    const session = sessions.get(id);
    gpu.abort(error);
    sessions.delete(id);
    queueMicrotask(() => {
      session?.raw.dispose();
      if (signal.aborted) return;
      onRaw?.(null);
      for (const source of terrainSources) {
        if (map.getLayer(source)) map.removeLayer(source);
        if (map.getSource(source)) map.removeSource(source);
      }
      map.fire("error", {error, sourceId: terrainSources[0]});
    });
  };
  let raw: RawTerrain;
  try {
    raw = await RawTerrain.create(map,onFailure,onAppearance,sdrOutput);
  } catch (cause) {
    throw new TerrainGPUError("GPU 地形初始化失败", {cause});
  }
  if (terrainSignal.aborted) {
    raw.dispose();
    if (!signal.aborted) terrainSignal.throwIfAborted();
    return;
  }
  sessions.set(id, {map, signal: terrainSignal, water: new TerrainWaterShapes(map, terrainSignal), raw, scheduleOnly: sdrOutput});
  terrainSignal.addEventListener("abort", () => {
    sessions.delete(id);
    if (!gpu.signal.aborted) raw.dispose();
  }, {once:true});
  onRaw?.(raw);
  const addSource = async (dataset: "terrain-rgb-v2" | "ocean-rgb") => {
    const metadata = await loadTerrainTileJSON(dataset, apiKey, terrainSignal);
    terrainSignal.throwIfAborted();
    const source = terrainSources[Number(dataset === "ocean-rgb")];
    map.addSource(source, {
      type: "raster-dem", encoding: "mapbox",
      tiles: metadata.tiles.map(tile => {
        const request = new URL(tile);
        request.searchParams.set("replayElevation", id);
        // URL serializes placeholders, restore them for MapLibre substitution.
        return request.href.replace(/^https:/, "elevation-dem:").replace(/%7B/gi, "{").replace(/%7D/gi, "}");
      }),
      tileSize: 512, minzoom: metadata.minzoom ?? 0,
      maxzoom: metadata.maxzoom ?? (dataset === "ocean-rgb" ? 7 : 14), attribution: metadata.attribution,
    });
    const before = (map.getStyle().layers ?? []).find(layer => layer.id !== "elevation-glass")?.id;
    map.addLayer({id: source, type: "color-relief", source, paint: {
      "color-relief-opacity": 0,
    }}, before);
  };
  await addSource("terrain-rgb-v2");
  await addSource("ocean-rgb").catch(error => {
    if (terrainSignal.aborted) throw error;
    map.fire("error", {error, sourceId: terrainSources[1]});
  });
  if (!terrainSignal.aborted) updateWaterOpacity(map);
}
