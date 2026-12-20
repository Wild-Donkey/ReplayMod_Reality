import {useLayoutEffect, useRef, useState} from "react";
import type {Map as GLMap} from "maplibre-gl";
import {lightPollutionCoverage, lightPollutionMaxZoom, lightPollutionRasterTiles} from "../../../shared/lightPollutionAtlas";
import type {TerrainTilePosition} from "../../../shared/terrainTiles";
import type {ReplayScene} from "../../render-engine/ReplayScene";
import type {LayerVisibility} from "../../render-engine/LayerVisibility";
import {loadMapBytes} from "../../shared/mapResource";
import {cacheAstronomyTile, renderAstronomyFrame, renderAstronomyWaterMask, renderTwilightMask} from "../map/terrainTileClient";
import {captureViewport, reprojectViewport} from "../map/ViewportReprojection";
import {daylightDisplayZones, twilightBands, type AstronomyMapState} from "./astronomy";
import {projectAstronomyDirections, projectWaterRings, sampleAstronomyViewport, twilightThresholds} from "./AstronomyOverlay";
import {defaultLightPollutionExposure, lightPollutionGrayRamp, lightPollutionZoneCode, tilePalette} from "./lightPollution";

const zones = Float64Array.from([
  ...twilightBands.slice(0, 4).map(band => lightPollutionZoneCode(band.zone)),
  lightPollutionZoneCode(daylightDisplayZones.land),
  lightPollutionZoneCode(daylightDisplayZones.water),
]);

const skyOpacity = (visibility: LayerVisibility) => Object.values(visibility).some(Boolean) ? .65 : 1;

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

export function NativeAstronomyOverlay({map, state, scene, onExposure}: {
  map: GLMap; state: AstronomyMapState; scene: ReplayScene; onExposure: (value: number) => void;
}) {
  const surface = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);
  const latest = useRef(state);
  const repaint = useRef<() => void>(null);

  useLayoutEffect(() => {
    const canvas = surface.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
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
    let opacity = skyOpacity(scene.current.visibility);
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
        void loadMapBytes(`${lightPollutionRasterTiles}/${file}`, signal).then(image => {
          if (!wanted.has(key)) return;
          return cacheAstronomyTile({kind: "astronomy-tile", image, palette: tilePalette, tile}, signal).then(() => {
            if (loaded.size >= 48) loaded.delete(loaded.keys().next().value!);
            loaded.add(key);
            invalidate();
          });
        }).then(() => retryAt.delete(key)).catch(error => {
          if (signal.aborted) return;
          console.warn("光污染原生瓦片载入失败", error);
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
      if (presentedViewport) canvas.style.transform = reprojectViewport(map.transform, presentedViewport);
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
      if (!event.sourceId?.startsWith("astronomy-water-source-")) return;
      waterRevision++;
      invalidate();
    };
    const releaseScene = scene.subscribe(({visibility}) => {
      const next = skyOpacity(visibility);
      if (next === opacity) return;
      opacity = next;
      invalidate();
    });

    async function renderFrame() {
      const {clientWidth: viewWidth, clientHeight: viewHeight} = container;
      if (!viewWidth || !viewHeight) return;
      const scale = Math.min(1, 4096 / Math.max(viewWidth, viewHeight));
      const width = Math.max(1, Math.floor(viewWidth * scale)), height = Math.max(1, Math.floor(viewHeight * scale));
      const revision = cameraRevision, waterAt = waterRevision;
      const frameViewport = captureViewport(map.transform);
      const state = latest.current;
      const zoom = Math.min(lightPollutionMaxZoom, Math.max(0, Math.round(map.getZoom() - 1)));
      if (grid?.revision !== revision) grid = {revision, value: sampleAstronomyViewport(map, viewWidth, viewHeight, true)};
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
            rings: projectWaterRings(map, new Set(map.getStyle().layers.flatMap(layer =>
              layer.type === "fill" && layer["source-layer"] === "water" ? [layer.source] : [])))}, signal),
      ]);
      twilight = {revision, sun: state.sun, pixels: twilightPixels};
      if (water?.pixels !== waterPixels)
        water = {revision: waterAt, pixels: waterPixels, present: waterPixels.some(value => value >= 128)};
      const layout = Float64Array.of(opacity, viewWidth / width, viewHeight / height,
        projection ? projection.origin.x * width / viewWidth : -1,
        projection ? projection.origin.y * height / viewHeight : -1);
      const result = await renderAstronomyFrame({kind: "astronomy-frame", width, height, columns, rows, zoom, layout,
        grid: mercator!, ramp: lightPollutionGrayRamp(presented), zones, twilight: twilightPixels, water: waterPixels, rays}, signal);
      if (presentedViewport && (revision !== cameraRevision || map.isMoving())) return;
      if (signal.aborted || width !== Math.floor(container.clientWidth * scale) || height !== Math.floor(container.clientHeight * scale)) return;
      if (canvas!.width !== width) canvas!.width = width;
      if (canvas!.height !== height) canvas!.height = height;
      context!.putImageData(new ImageData(result.pixels, width, height), 0, 0);
      presentedViewport = frameViewport;
      canvas!.style.width = `${viewWidth}px`;
      canvas!.style.height = `${viewHeight}px`;
      canvas!.style.transform = revision === cameraRevision ? "" : reprojectViewport(map.transform, frameViewport);
      setFailed(false);
      canvas!.dataset.astronomyFrame = "ready";
      canvas!.dataset.atlasReady = String(loaded.size !== 0);
      canvas!.dataset.waterPresent = String(water?.present === true);
      container.dataset.twilightReady = "true";
      container.dataset.astronomyWaterReady = "true";
      if (result.exposure > 0) target = result.exposure;
    }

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
      canvas.style.transform = canvas.style.width = canvas.style.height = "";
      delete container.dataset.twilightReady;
      delete container.dataset.astronomyWaterReady;
    };
  }, [map, onExposure, scene]);

  useLayoutEffect(() => {
    latest.current = state;
    repaint.current?.();
  }, [state]);

  return <>
    <canvas className="map-container native-astronomy-canvas" ref={surface} style={{transformOrigin: "0 0"}} aria-hidden="true"/>
    {failed && <div className="map-message map-error" role="status">C++ 天文叠层暂不可用。</div>}
  </>;
}
