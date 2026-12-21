import {useLayoutEffect, useRef, useState} from "react";
import type {Map as GLMap} from "maplibre-gl";
import {lightPollutionCoverage, lightPollutionMaxZoom, lightPollutionRasterTiles} from "../../../shared/lightPollutionAtlas";
import type {TerrainTilePosition} from "../../../shared/terrainTiles";
import type {ReplayScene} from "../../render-engine/ReplayScene";
import type {LayerVisibility} from "../../render-engine/LayerVisibility";
import {loadMapBytes} from "../../shared/mapResource";
import {cacheAstronomyTile, renderAstronomyFrame, renderAstronomyWaterMask, renderTwilightMask} from "../map/terrainTileClient";
import {setAstronomyWaterMaskEnabled} from "../map/water";
import {captureViewport, reprojectViewport} from "../map/ViewportReprojection";
import {daylightDisplayZones, twilightBands, type AstronomyMapState} from "./astronomy";
import {projectAstronomyDirections, projectWaterRings, sampleAstronomyViewport, twilightThresholds} from "./AstronomyProjection";
import {defaultLightPollutionExposure, lightPollutionGrayRamp, lightPollutionZoneCode, tilePalette} from "./lightPollution";

const zones = Float64Array.from([
  ...twilightBands.slice(0, 4).map(band => lightPollutionZoneCode(band.zone)),
  lightPollutionZoneCode(daylightDisplayZones.land),
  lightPollutionZoneCode(daylightDisplayZones.water),
]);

function skyOpacity(visibility: LayerVisibility, nativeBasemap: boolean) {
  return (nativeBasemap ? Object.values(visibility).some(Boolean) : visibility.elevation) ? .65 : 1;
}

function waterSources(map: GLMap) {
  const style = map.getStyle();
  return new Set(style?.layers.flatMap(layer =>
    layer.type === "fill" && layer["source-layer"] === "water" && style.sources[layer.source]?.type === "vector"
      ? [layer.source] : []));
}

async function loadAtlasTile(file: string, signal: AbortSignal) {
  const url = `${lightPollutionRasterTiles}/${file}`;
  if (window.replaymod) return loadMapBytes(url, signal);
  let response = await fetch(url, {signal});
  if (response.status === 404) response = await fetch(`${lightPollutionRasterTiles}/black.png`, {signal});
  if (!response.ok) throw new Error(`光污染瓦片加载失败 (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

function atlasTiles(map: GLMap) {
  const tiles = new Map<string, TerrainTilePosition>([["0/0/0", {z: 0, x: 0, y: 0}]]);
  for (const tile of map.coveringTiles({tileSize: 1024, minzoom: 0, maxzoom: lightPollutionMaxZoom, roundZoom: true})) {
    const {z, x, y} = tile.canonical;
    const latitude = (edge: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * edge / 2 ** z))) * 180 / Math.PI;
    if (latitude(y + 1) >= lightPollutionCoverage[3] || latitude(y) <= lightPollutionCoverage[1]) continue;
    tiles.set(`${z}/${x}/${y}`, {z, x, y});
  }
  return tiles;
}

export function AstronomyOverlay({map, state, scene, nativeBasemap, onExposure}: {
  map: GLMap; state: AstronomyMapState; scene: ReplayScene; nativeBasemap: boolean; onExposure: (value: number) => void;
}) {
  const surface = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(state);
  const repaint = useRef<() => void>(null);

  useLayoutEffect(() => {
    const output = surface.current;
    if (!output) return;
    const canvas = nativeBasemap ? output : document.createElement("canvas");
    const context = canvas.getContext("2d");
    const directionsContext = nativeBasemap ? null : output.getContext("2d");
    if (!context || (!nativeBasemap && !directionsContext)) return;
    const alignSky = () => {
      const mapCanvas = map.getCanvas();
      if (canvas.nextElementSibling !== mapCanvas) mapCanvas.before(canvas);
    };
    if (!nativeBasemap) {
      canvas.setAttribute("aria-hidden", "true");
      canvas.dataset.astronomySky = "";
      Object.assign(canvas.style, {position: "absolute", inset: "0", transformOrigin: "0 0", pointerEvents: "none"});
      alignSky();
      map.on("render", alignSky);
      setAstronomyWaterMaskEnabled(map, true);
    }
    const container = map.getContainer();
    const viewport = document.querySelector<HTMLElement>(".map-interaction-area");
    const controller = new AbortController();
    const {signal} = controller;
    let animation = 0;
    let pending = false;
    let dirty = true;
    let cameraRevision = 0;
    let presentedViewport: ReturnType<typeof captureViewport> | undefined;
    let waterRevision = 0;
    let sources = waterSources(map);
    let grid: {revision: number; value: ReturnType<typeof sampleAstronomyViewport>} | undefined;
    let water: {revision: number; pixels: Uint8Array<ArrayBuffer>; present: boolean} | undefined;
    let twilight: {revision: number; sun: AstronomyMapState["sun"]; pixels: Uint8Array<ArrayBuffer>} | undefined;
    let wanted = new Map<string, TerrainTilePosition>();
    const loaded = new Set<string>();
    const downloading = new Set<string>();
    const retryAt = new Map<string, number>();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let exposure = defaultLightPollutionExposure;
    let target = exposure;
    let presented = exposure;
    let lastAnimation = performance.now();
    let opacity = skyOpacity(scene.current.visibility, nativeBasemap);
    onExposure(exposure);

    const schedule = () => {
      if (!animation && !signal.aborted && (!presentedViewport || !map.isMoving())) animation = requestAnimationFrame(update);
    };
    const invalidate = () => { dirty = true; schedule(); };

    const fetchNextTiles = () => {
      if (signal.aborted) return;
      clearTimeout(retryTimer);
      for (const [key, tile] of wanted) {
        if (downloading.size >= 4) break;
        if (loaded.has(key) || downloading.has(key) || (retryAt.get(key) ?? 0) > performance.now()) continue;
        downloading.add(key);
        if (retryAt.size >= 128) retryAt.delete(retryAt.keys().next().value!);
        retryAt.set(key, Infinity);
        const file = `tile_${tile.z}_${tile.x}_${tile.y}.png`;
        void loadAtlasTile(file, signal).then(image => {
          if (!wanted.has(key)) return;
          return cacheAstronomyTile({kind: "astronomy-tile", image, palette: tilePalette, tile}, signal).then(() => {
            if (loaded.size >= 48) loaded.delete(loaded.keys().next().value!);
            loaded.add(key);
            invalidate();
          });
        }).then(() => retryAt.delete(key)).catch(error => {
          if (signal.aborted) return;
          console.warn("光污染瓦片载入失败", error);
          retryAt.set(key, performance.now() + 30_000);
        }).finally(() => { downloading.delete(key); fetchNextTiles(); });
      }
      if (downloading.size >= 4) return;
      const nextRetry = Math.min(...Array.from(wanted.keys(), key => retryAt.get(key) ?? Infinity));
      if (Number.isFinite(nextRetry)) retryTimer = setTimeout(fetchNextTiles, Math.max(1, nextRetry - performance.now()));
    };
    const updateTiles = () => {
      wanted = atlasTiles(map);
      for (const key of wanted.keys()) if (loaded.delete(key)) loaded.add(key);
      fetchNextTiles();
    };
    const paintCamera = () => {
      if (!presentedViewport) return;
      const transform = reprojectViewport(map.transform, presentedViewport);
      canvas.style.transform = output.style.transform = transform;
    };
    const invalidateCamera = () => {
      paintCamera();
      cameraRevision++;
      waterRevision++;
      invalidate();
    };
    const settleCamera = () => {
      updateTiles();
      invalidate();
    };
    const updateWater = (event: {sourceId?: string}) => {
      if (!event.sourceId || !sources.has(event.sourceId)) return;
      waterRevision++;
      invalidate();
    };
    const updateWaterSources = () => {
      const next = waterSources(map);
      if (next.size === sources.size && Array.from(next).every(source => sources.has(source))) return;
      sources = next;
      waterRevision++;
      invalidate();
    };
    const releaseScene = scene.subscribe(({visibility}) => {
      const next = skyOpacity(visibility, nativeBasemap);
      if (next === opacity) return;
      opacity = next;
      invalidate();
    });

    const renderFrame = async () => {
      const {clientWidth: viewWidth, clientHeight: viewHeight} = container;
      if (!viewWidth || !viewHeight) return;
      const scale = Math.min(1, 4096 / Math.max(viewWidth, viewHeight));
      const width = Math.max(1, Math.floor(viewWidth * scale)), height = Math.max(1, Math.floor(viewHeight * scale));
      const revision = cameraRevision, waterAt = waterRevision;
      const frameViewport = captureViewport(map.transform);
      const state = latest.current;
      const zoom = Math.min(lightPollutionMaxZoom, Math.max(0, Math.round(map.getZoom() - 1)));
      if (grid?.revision !== revision) grid = {revision, value: sampleAstronomyViewport(map, viewWidth, viewHeight)};
      const {columns, rows, vectors, mercator} = grid.value;
      const projection = projectAstronomyDirections(map, state, viewport);
      const rays = Float64Array.from(projection?.rays.flatMap(({x, y, color, opacity}) =>
        [x * width / viewWidth, y * height / viewHeight, Number.parseInt(color.slice(1), 16), opacity]) ?? []);
      const [twilightPixels, waterPixels] = await Promise.all([
        twilight?.revision === revision && twilight.sun === state.sun ? twilight.pixels :
          renderTwilightMask({kind: "twilight", columns, rows, width, height, vectors,
            sun: Float64Array.from(state.sun), thresholds: twilightThresholds}, signal),
        water?.revision === waterAt ? water.pixels :
          renderAstronomyWaterMask({kind: "astronomy-water", width, height, viewWidth, viewHeight,
            rings: projectWaterRings(map, sources)}, signal),
      ]);
      twilight = {revision, sun: state.sun, pixels: twilightPixels};
      if (water?.pixels !== waterPixels)
        water = {revision: waterAt, pixels: waterPixels, present: waterPixels.some(value => value >= 128)};
      const layout = Float64Array.of(opacity, viewWidth / width, viewHeight / height,
        projection ? projection.origin.x * width / viewWidth : -1,
        projection ? projection.origin.y * height / viewHeight : -1);
      const result = await renderAstronomyFrame({kind: "astronomy-frame", separateDirections: !nativeBasemap,
        width, height, columns, rows, zoom, layout, grid: mercator, ramp: lightPollutionGrayRamp(presented), zones, twilight: twilightPixels, water: waterPixels, rays}, signal);
      if (presentedViewport && (revision !== cameraRevision || map.isMoving() ||
          waterAt !== waterRevision || state !== latest.current)) return;
      if (signal.aborted || width !== Math.floor(container.clientWidth * scale) || height !== Math.floor(container.clientHeight * scale)) return;
      const paint = (surface: HTMLCanvasElement, target: CanvasRenderingContext2D, pixels?: Uint8ClampedArray<ArrayBuffer>) => {
        if (surface.width !== width) surface.width = width;
        if (surface.height !== height) surface.height = height;
        if (pixels) target.putImageData(new ImageData(pixels, width, height), 0, 0);
        else target.clearRect(0, 0, width, height);
        surface.style.width = `${viewWidth}px`;
        surface.style.height = `${viewHeight}px`;
      };
      paint(canvas, context, result.pixels);
      if (directionsContext) paint(output, directionsContext, result.directions);
      presentedViewport = frameViewport;
      canvas.style.transform = output.style.transform = revision === cameraRevision ? "" : reprojectViewport(map.transform, frameViewport);
      setFailed(false);
      output.dataset.astronomyFrame = "ready";
      output.dataset.atlasReady = String(loaded.size !== 0);
      output.dataset.waterPresent = String(water?.present === true);
      container.dataset.twilightReady = "true";
      container.dataset.astronomyWaterReady = "true";
      if (result.exposure > 0) target = result.exposure;
    };

    function update(now: number) {
      animation = 0;
      if (signal.aborted || pending || (presentedViewport && map.isMoving())) return;
      exposure += (target - exposure) * (1 - Math.exp(-Math.min(50, Math.max(0, now - lastAnimation)) / 350));
      lastAnimation = now;
      if (Math.abs(target - exposure) < .01) exposure = target;
      const quantized = exposure === target ? target : Math.round(exposure * 50) / 50;
      if (quantized !== presented) {
        presented = quantized;
        onExposure(presented);
        dirty = true;
      }
      if (!dirty) {
        if (exposure !== target) schedule();
        return;
      }
      pending = true;
      dirty = false;
      void renderFrame().catch(error => {
        if (!signal.aborted) {
          setFailed(true);
          console.warn("C++ 天文画面渲染失败", error);
        }
      }).finally(() => {
        pending = false;
        if (dirty || exposure !== target) schedule();
      });
    }
    repaint.current = invalidate;
    map.on("move", invalidateCamera);
    map.on("moveend", settleCamera);
    map.on("resize", invalidateCamera);
    map.on("resize", updateTiles);
    map.on("sourcedata", updateWater);
    map.on("styledata", updateWaterSources);
    const resize = new ResizeObserver(invalidate);
    if (viewport) resize.observe(viewport);
    updateTiles();
    schedule();
    return () => {
      repaint.current = null;
      controller.abort();
      cancelAnimationFrame(animation);
      clearTimeout(retryTimer);
      releaseScene();
      resize.disconnect();
      map.off("move", invalidateCamera);
      map.off("moveend", settleCamera);
      map.off("resize", invalidateCamera);
      map.off("resize", updateTiles);
      map.off("sourcedata", updateWater);
      map.off("styledata", updateWaterSources);
      if (!nativeBasemap) {
        map.off("render", alignSky);
        setAstronomyWaterMaskEnabled(map, false);
        canvas.remove();
      }
      output.getContext("2d")?.clearRect(0, 0, output.width, output.height);
      output.style.transform = output.style.width = output.style.height = "";
      delete output.dataset.astronomyFrame;
      delete output.dataset.atlasReady;
      delete output.dataset.waterPresent;
      delete container.dataset.twilightReady;
      delete container.dataset.astronomyWaterReady;
    };
  }, [map, nativeBasemap, onExposure, scene]);

  useLayoutEffect(() => {
    latest.current = state;
    repaint.current?.();
  }, [state]);

  return <>
    <canvas className={nativeBasemap ? "map-container native-astronomy-canvas" : "astronomy-map-overlay"} ref={surface} style={{transformOrigin: "0 0"}} aria-hidden="true"/>
    {failed && <div className="map-message map-error" role="status">C++ 天文叠层暂不可用。</div>}
  </>;
}
