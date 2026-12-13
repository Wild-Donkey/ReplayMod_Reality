import type maplibregl from "maplibre-gl";
import type {createPublicBasemap} from "../map/PublicBasemap";
import {ROAD_OPACITY_SCALE} from "../../../shared/basemapStyle";
import {waitForMapFrame} from "../../render-engine/MapFrameBarrier";
import {drawMinimapTrail, type TrailPoint} from "./MinimapTrail";
import {MINIMAP_SIZE} from "./CircularMinimap";

type PublicBasemap = ReturnType<typeof createPublicBasemap>;

export type FrameStage = "map-init" | "map-resource" | "roads" | "buildings" | "basemap" | "terrain" | "annotations";

export class FrameRenderError extends Error {
  constructor(readonly stage: FrameStage, message: string, cause?: unknown) {
    const detail = cause instanceof Error ? cause.message : cause === undefined ? "" : String(cause);
    super(detail ? `${message} ${detail}` : message, {cause});
  }
}

export function composeNavigationFrame(canvas: HTMLCanvasElement, map: maplibregl.Map | null,
  publicMap: PublicBasemap | null, trail?: readonly TrailPoint[], nativeBase?: HTMLCanvasElement) {
  const source = nativeBase ?? map?.getCanvas();
  const width = source?.width ?? MINIMAP_SIZE, height = source?.height ?? MINIMAP_SIZE;
  if (canvas.width !== width || canvas.height !== height) {canvas.width=width;canvas.height=height;}
  const context=canvas.getContext("2d")!;
  context.setTransform(1,0,0,1,0,0);context.clearRect(0,0,canvas.width,canvas.height);
  const terrain=publicMap?.terrain?.canvas;
  if(terrain && terrain.style.display!=="none" && terrain.style.visibility!=="hidden") {
    context.globalAlpha=.58;context.drawImage(terrain,0,0,canvas.width,canvas.height);context.globalAlpha=1;
  }
  const roads = publicMap?.roads;
  if(roads && roads.container.style.visibility!=="hidden" && roads.container.style.display!=="none") {
    context.globalCompositeOperation="screen";context.globalAlpha=ROAD_OPACITY_SCALE;
    context.drawImage(roads.getCanvas(),0,0,canvas.width,canvas.height);
    context.globalCompositeOperation="source-over";context.globalAlpha=1;
  }
  if (source) context.drawImage(source,0,0);
  context.setTransform(canvas.width/MINIMAP_SIZE,0,0,canvas.height/MINIMAP_SIZE,0,0);
  if (trail) drawMinimapTrail(context,trail,MINIMAP_SIZE);
  return canvas;
}

export async function waitNavigationFrame(map: maplibregl.Map, layers: PublicBasemap | null,
  failure: () => string | null, signal: AbortSignal, immediate = false,
  recordStage?: (stage: FrameStage, milliseconds: number) => void) {
  if (!layers) throw new FrameRenderError("map-init", "地图尚未就绪。");
  const initStarted = performance.now();
  try { await layers.ready; }
  catch (cause) {
    signal.throwIfAborted();
    throw new FrameRenderError("map-resource", "底图资源初始化失败。", cause);
  }
  recordStage?.("map-resource", performance.now() - initStarted);
  if (failure()) throw new FrameRenderError("map-resource", `地图资源加载失败：${failure()}`);
  const layersStarted = performance.now();
  await Promise.all([
    layers.roads?.waitForFrame(signal, immediate).then(ready => {
      if (!ready) throw new FrameRenderError("roads", "道路图层未完成渲染。");
      recordStage?.("roads", performance.now() - layersStarted);
    }),
    layers.buildings?.waitForFrame(signal, immediate).then(ready => {
      if (!ready) throw new FrameRenderError("buildings", "建筑图层未完成渲染。");
      recordStage?.("buildings", performance.now() - layersStarted);
    }),
  ]);
  // The base terrain composite consumes the building mask rendered above.
  const basemapStarted = performance.now();
  if (!await waitForMapFrame(map, signal, undefined, immediate)) throw new FrameRenderError("basemap", "底图未完成渲染。");
  recordStage?.("basemap", performance.now() - basemapStarted);
  const terrainStarted = performance.now();
  try { await layers.terrain?.waitForFrame(); }
  catch (cause) {
    signal.throwIfAborted();
    throw new FrameRenderError("terrain", "地形 GPU 帧未完成。", cause);
  }
  recordStage?.("terrain", performance.now() - terrainStarted);
  if (failure()) throw new FrameRenderError("map-resource", `地图资源加载失败：${failure()}`);
}
