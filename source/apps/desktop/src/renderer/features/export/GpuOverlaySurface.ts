import type maplibregl from "maplibre-gl";
import { normalizeLongitudeDelta } from "../../shared/geography";
import type { createPublicBasemap } from "../map/PublicBasemap";
import { MINIMAP_SIZE } from "./CircularMinimap";
import { composeNavigationFrame, waitNavigationFrame, type FrameStage } from "./NavigationFrame";
import type { TrailPoint } from "./MinimapTrail";
import { drawOverlay, type OverlayAppearance, type OverlayValue } from "./drawOverlay";
import { sample, sampleTrail } from "./OverlayTrajectory";
import type { GpuOverlayDecoration, GpuOverlayStart } from "../../../shared/gpuOverlay";
import { frameMetricQuery, frameMetricStride } from "../../../shared/timelineMetrics";
import { calibrateMediaHeading } from "./MinimapHeading";
import { ReplayScene } from "../../render-engine/ReplayScene";
import type { ReplayCanvasCapture } from "../../render-engine/export/ReplayCanvasCapture";
import { registerMapStyleChannels } from "../../render-engine/MapRenderChannels";

interface SurfaceFrame {
  index?: number;
  timestamp: number;
  value: OverlayValue & {mapSpeed: number};
  covered: boolean;
  trail: readonly {longitude: number; latitude: number; time: number}[];
}

const EXPORT_TILE_CACHE_ZOOM_LEVELS = 2;

declare global {
  interface Window {
    replayGpuOverlay?: {
      initialize: (settings: OverlayAppearance & {textureRows?: number; trace?: boolean}) => void;
      draw: (frame: SurfaceFrame) => Promise<void>;
      drawIndex: (index: number) => Promise<boolean | "reuse">;
      drawBatch: (index: number) => Promise<boolean>;
      drawNativeBatch: (index: number) => Promise<{changed: boolean; decorations: (GpuOverlayDecoration | null)[]}>;
      stats: () => {mapFrames: number; reusedMapFrames: number; mapReadyMs: number; drawnFrames: number};
    };
  }
}

export function mountGpuOverlaySurface(root: HTMLElement) {
  Object.assign(document.documentElement.style, {background: "transparent", overflow: "hidden"});
  Object.assign(document.body.style, {background: "transparent", margin: "0"});
  Object.assign(root.style, {background: "transparent", width: "100vw", height: "100vh"});
  const canvas = document.createElement("canvas");
  Object.assign(canvas.style, {display: "block", width: "100%", height: "100%"});
  const container = document.createElement("div");
  Object.assign(container.style, {position: "fixed", left: "-10000px", top: "0",
    width: `${MINIMAP_SIZE}px`, height: `${MINIMAP_SIZE}px`});
  root.append(canvas, container);
  const basemap = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) throw new Error("无法创建 GPU 导出叠层画布");
  const lifetime = new AbortController();
  let settings: OverlayAppearance | undefined;
  let map: maplibregl.Map | null = null;
  let layers: ReturnType<typeof createPublicBasemap> | null = null;
  let failure: string | null = null;
  let previousView: [number, number, number, number] | undefined;
  const trailProjection = new Map<number, {longitude: number; latitude: number; point: TrailPoint}>();
  let job: GpuOverlayStart | undefined;
  let finishStart!: (result: {job: GpuOverlayStart} | {error: unknown}) => void;
  const startReady = new Promise<{job: GpuOverlayStart} | {error: unknown}>(resolve => { finishStart = resolve; });
  let headingAt: ReturnType<typeof calibrateMediaHeading> | undefined;
  let metricBatch: Float64Array | undefined;
  let batchStart = -1;
  let nextIndex = 0;
  let textureRows = 1;
  let trace = false;
  let previousFrame: SurfaceFrame | undefined;
  let decoration: GpuOverlayDecoration | null = null;
  const scene = new ReplayScene();
  let releaseChannels: (() => void) | undefined;
  let capture: ReplayCanvasCapture | undefined;
  let savedAnnotations: HTMLCanvasElement | null = null;
  const annotationBounds: [number, number, number, number][] = [];
  const mapStageMs: Partial<Record<FrameStage, number>> = {};
  const stats = {mapFrames: 0, reusedMapFrames: 0, mapReadyMs: 0, mapStageMs, drawnFrames: 0, reusedTrailPoints: 0, annotationFrames: 0};
  const recordMapStage = (stage: FrameStage, milliseconds: number) => {
    mapStageMs[stage] = (mapStageMs[stage] ?? 0) + milliseconds;
  };

  async function prepareMap(center: [number, number], zoom: number, bearing: number) {
    if (map) return map;
    const appSettings = window.replaymod?.settings;
    const key = appSettings?.maptilerApiKey;
    if (!key) throw new Error("小地图导出缺少地图配置");
    if (trace) console.info("[export-gpu] Loading map modules");
    const [{default: maplibre}, {cachedMapRequest}, {createPublicBasemap, publicBasemapStyle}] = await Promise.all([
      import("maplibre-gl"),
      import("../../shared/cache"),
      import("../map/PublicBasemap"),
    ]);
    lifetime.signal.throwIfAborted();
    if (trace) console.info("[export-gpu] Map modules ready");
    const instance = new maplibre.Map({
      container, center, zoom, bearing, interactive: false, attributionControl: false,
      canvasContextAttributes: {preserveDrawingBuffer: true},
      style: publicBasemapStyle(key), transformRequest: cachedMapRequest,
      fadeDuration: 0, bearingSnap: 0, pixelRatio: canvas.width / 1920,
      maxTileCacheZoomLevels: EXPORT_TILE_CACHE_ZOOM_LEVELS,
    });
    if (trace) console.info("[export-gpu] Map style ready");
    map = instance;
    instance.on("error", event => { failure = event.error?.message ?? "地图资源加载失败"; });
    await new Promise<void>((resolve, reject) => {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(60_000)]);
      const cleanup = () => {
        instance.off("style.load", loaded);
        instance.off("error", failed);
        signal.removeEventListener("abort", abort);
      };
      const loaded = () => { cleanup(); resolve(); };
      const failed = () => {
        cleanup();
        reject(new Error(`小地图底图样式加载失败。${failure ?? ""}`));
      };
      const abort = () => {
        cleanup();
        reject(lifetime.signal.aborted ? lifetime.signal.reason : new Error("小地图底图样式加载超时。"));
      };
      instance.on("style.load", loaded);
      instance.on("error", failed);
      signal.addEventListener("abort", abort, {once: true});
    });
    const visibility = job ? scene.current.visibility : undefined;
    layers = createPublicBasemap(instance, key, lifetime.signal, {
      language: appSettings.mapLanguage,
      buildingCacheLimitMB: appSettings.buildingCacheLimitMB,
      boundaries: false,
      maxTileCacheZoomLevels: EXPORT_TILE_CACHE_ZOOM_LEVELS,
      persistBuildingMemory: false,
      elevation: visibility?.elevation,
      terrainSdrOutput: true,
      roads: visibility?.roads,
      buildings: visibility?.buildings,
      transit: visibility?.transit,
    });
    if (visibility) {
      releaseChannels = registerMapStyleChannels(scene, instance, "gpu-export/map", layer =>
        layer.id.startsWith("urban-transit-") ? "transit"
          : layer.type === "line" && /road|street|transport|bridge|tunnel|highway/i.test(layer.id) ? "roads" : null);
    }
    return instance;
  }

  window.replayGpuOverlay = {
    stats: () => ({...stats}),
    initialize(options) {
      if (settings) throw new Error("GPU 导出画布已初始化");
      settings = options;
      textureRows = options.textureRows ?? 1;
      trace = options.trace ?? false;
      canvas.width = options.width;
      canvas.height = (options.height - (options.top ?? 0)) * textureRows;
    },
    async draw({index, timestamp, value, covered, trail}) {
      if (!settings) throw new Error("GPU 导出画布尚未初始化");
      let composed: HTMLCanvasElement | null = null;
      let projectedTrail: TrailPoint[] | undefined;
      if (settings.showMap && covered) {
        const mapStarted = performance.now();
        const center: [number, number] = [value.longitude, value.latitude];
        const zoom = 16.8 - Math.min(value.mapSpeed, 140) / 42;
        const initializing = previousView === undefined;
        const map = await prepareMap(center, zoom, value.course);
        if (initializing) recordMapStage("map-init", performance.now() - mapStarted);
        const view: [number, number, number, number] = [...center, zoom, value.course];
        let redraw = true;
        if (previousView) {
          // Bound drift against the last rendered map, so subpixel changes never accumulate.
          const longitude = previousView[0] + normalizeLongitudeDelta(center[0], previousView[0]);
          const position = map.project([longitude, center[1]]);
          const radius = MINIMAP_SIZE / 2;
          const scale = 2 ** (zoom - previousView[2]);
          const radians = normalizeLongitudeDelta(value.course, previousView[3]) * Math.PI / 180;
          const drift = Math.hypot(position.x - radius, position.y - radius) * scale +
            radius * (Math.abs(scale - 1) + 2 * Math.sin(Math.abs(radians) / 2));
          redraw = !Number.isFinite(drift) || drift * settings.width / 1920 > 0.75;
        }
        if (redraw) {
          if (trace && !previousView) console.info("[export-gpu] Waiting for map layers");
          map.jumpTo({center, zoom, bearing: value.course});
          const bounds = map.getBounds();
          const dx = bounds.getEast() - bounds.getWest(), dy = bounds.getNorth() - bounds.getSouth();
          // Leave room for point symbols and keep wrapped views conservative.
          const west = bounds.getWest() - dx, east = bounds.getEast() + dx;
          const south = bounds.getSouth() - dy, north = bounds.getNorth() + dy;
          const visibleAnnotations = annotationBounds.some(([left, bottom, right, top]) =>
            west < -180 || east > 180 || right - left > 180 ||
            (left <= east && right >= west && bottom <= north && top >= south));
          if (visibleAnnotations && !capture) {
            const {ReplayCanvasCapture} = await import("../../render-engine/export/ReplayCanvasCapture");
            lifetime.signal.throwIfAborted();
            capture = new ReplayCanvasCapture(container, scene, {width: MINIMAP_SIZE, height: MINIMAP_SIZE, annotationsOnly: true, pixelRatio: canvas.width / 1920});
          }
          await Promise.all([
            visibleAnnotations ? capture!.capture(timestamp, index ?? 0, {longitude: center[0], latitude: center[1], zoom,
              bearing: value.course, pitch: 0}, lifetime.signal).then(annotations => {
                if (!annotations) throw new Error("GPU 导出标注帧未完成");
                // The WebGL drawing buffer can clear while the basemap is still loading.
                const snapshot = savedAnnotations ??= document.createElement("canvas");
                if (snapshot.width !== annotations.width) snapshot.width = annotations.width;
                if (snapshot.height !== annotations.height) snapshot.height = annotations.height;
                const target = snapshot.getContext("2d")!;
                target.globalCompositeOperation = "copy";
                target.drawImage(annotations, 0, 0);
                stats.annotationFrames++;
              }) : undefined,
            waitNavigationFrame(map, layers, () => failure, lifetime.signal, true, recordMapStage),
          ]);
          if (trace && !previousView) console.info("[export-gpu] Map layers ready");
          stats.mapReadyMs += performance.now() - mapStarted;
          stats.mapFrames++;
          if (!visibleAnnotations) savedAnnotations = null;
          composeNavigationFrame(basemap, map, layers);
          previousView = view;
          trailProjection.clear();
        } else {
          stats.reusedMapFrames++;
        }
        composed = basemap;
        if (trail.length > 1) {
          projectedTrail = trail.map(({longitude, latitude, time}, index) => {
            // Both interpolated ends move between samples. Cache only history points.
            const cacheable = index > 0 && index < trail.length - 1;
            const cached = cacheable ? trailProjection.get(time) : undefined;
            if (cached && cached.longitude === longitude && cached.latitude === latitude) {
              stats.reusedTrailPoints++;
              return cached.point;
            }
            const {x, y} = map.project([longitude, latitude]);
            const point = {x, y, time};
            if (cacheable) {
              if (trailProjection.size >= 1024) {
                const oldest = trailProjection.keys().next();
                if (!oldest.done) trailProjection.delete(oldest.value);
              }
              trailProjection.set(time, {longitude, latitude, point});
            }
            return point;
          });
        }
      }
      drawOverlay(context, covered, timestamp, settings, composed, value, savedAnnotations, projectedTrail, (index ?? 0) % textureRows);
      stats.drawnFrames++;
    },
    async drawBatch(index) {
      let changed = false;
      for (let frame = index; frame < index + textureRows; frame++) {
        if (job && frame >= job.frames) break;
        if (await window.replayGpuOverlay!.drawIndex(frame) === true) changed = true;
      }
      return changed;
    },
    async drawNativeBatch(index) {
      const decorations: (GpuOverlayDecoration | null)[] = [];
      let changed = false;
      for (let frame = index; frame < index + textureRows; frame++) {
        if (job && frame >= job.frames) break;
        if (await window.replayGpuOverlay!.drawIndex(frame) === true) changed = true;
        decorations.push(decoration);
      }
      return {changed, decorations};
    },
    async drawIndex(index) {
      if (!job) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const result = await Promise.race([startReady, new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("离屏窗口未收到 GPU 导出初始化数据")), 8_000);
          })]);
          if ("error" in result) throw result.error;
          job = result.job;
        } finally {
          clearTimeout(timeout);
        }
      }
      if (index !== nextIndex || index >= job.frames) throw new Error("GPU 导出帧顺序错误");
      decoration = null;
      if (!job.snapshot.showMap && !job.snapshot.showStats) {
        nextIndex++;
        return false;
      }
      const {trajectory, visibility, heading} = job.snapshot;
      const id = trajectory.nativeDatasetId;
      if (id === undefined || !window.replaymod) throw new Error("缺少原生导出轨迹");
      const operation = job.snapshot.showMap ? "mapFrameMetrics" : "frameMetrics";
      const stride = frameMetricStride(operation);
      if (!metricBatch || index >= batchStart + metricBatch.length / stride) {
        batchStart = index;
        const count = Math.min(4096, job.frames - index);
        metricBatch = await window.replaymod.queryDatasetTimeline(id,
          frameMetricQuery(job.start, index, job.fps, count, window.replaymod.timelineFrameGrid, operation));
        if (metricBatch.length !== count * stride) throw new Error("GPU 导出指标长度不符");
      }
      const offset = (index - batchStart) * stride;
      const covered = metricBatch[offset + 1] === 1;
      if (!covered) {
        if (textureRows > 1) {
          const height = canvas.height / textureRows;
          context.resetTransform();
          context.clearRect(0, (index % textureRows) * height, canvas.width, height);
        }
        previousFrame = undefined;
        nextIndex++;
        return false;
      }
      const timestamp = job.start + index * 1000 / job.fps;
      const value = sample(trajectory, timestamp, metricBatch[offset], job.snapshot.showMap ? metricBatch[offset + 3] : 0);
      if (job.snapshot.showMap) {
        value.course = metricBatch[offset + 2];
        value.bearing = (heading ? headingAt?.(timestamp - heading.start) : null) ?? value.course;
      }
      const {showMap, showStats} = job.snapshot;
      if (job.nativeDecorations) {
        decoration = {timestamp, compass: {bearing: value.bearing, course: value.course},
          instruments: showStats ? {speed: value.speed, altitude: value.altitude, grade: value.grade} : undefined};
      }
      const trail = visibility.trajectory && showMap ? sampleTrail(trajectory, timestamp, value) : [];
      const previous = previousFrame;
      if (job.reuseFrames && previous) {
        const old = previous.value;
        const sameStats = !showStats || (
          Math.floor(Math.trunc(timestamp) / 1000) === Math.floor(Math.trunc(previous.timestamp) / 1000) &&
          value.speed.toFixed(1) === old.speed.toFixed(1) &&
          value.altitude.toFixed(0) === old.altitude.toFixed(0) &&
          value.grade.toFixed(1) === old.grade.toFixed(1)
        );
        const sameMap = !showMap || (
          value.longitude === old.longitude && value.latitude === old.latitude &&
          Math.min(value.mapSpeed, 140) === Math.min(old.mapSpeed, 140) &&
          value.bearing === old.bearing && value.course === old.course &&
          trail.length === previous.trail.length && trail.every((point, i) => {
            const before = previous.trail[i];
            return point.longitude === before.longitude && point.latitude === before.latitude && point.time === before.time;
          })
        );
        if (sameStats && sameMap) {
          nextIndex++;
          return "reuse";
        }
      }
      const frame = {index, timestamp, value, covered, trail};
      await window.replayGpuOverlay!.draw(frame);
      if (job.reuseFrames) previousFrame = frame;
      nextIndex++;
      return true;
    },
  };
  const unsubscribe = window.replaymod?.onGpuOverlayStart(start => {
    if (job) return;
    try {
      const {snapshot} = start;
      scene.setVisibility(snapshot.visibility);
      scene.setAnnotationGeometry(snapshot.annotations);
      if (snapshot.visibility.annotations) {
        for (const {geometry} of snapshot.annotations.features) {
          if (geometry.type !== "Point" && geometry.type !== "LineString") {
            annotationBounds.push([-Infinity, -Infinity, Infinity, Infinity]);
            continue;
          }
          const points = geometry.type === "Point" ? [geometry.coordinates] : geometry.coordinates;
          let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
          for (const [longitude, latitude] of points) {
            west = Math.min(west, longitude); east = Math.max(east, longitude);
            south = Math.min(south, latitude); north = Math.max(north, latitude);
          }
          annotationBounds.push([west, south, east, north]);
        }
      }
      if (snapshot.heading && snapshot.movement) {
        const {times, headings, start} = snapshot.heading;
        headingAt = calibrateMediaHeading(snapshot.movement, times, headings, start);
      }
      window.replayGpuOverlay!.initialize({...start, showMap: snapshot.showMap, showStats: snapshot.showStats});
      job = start;
      finishStart({job});
    } catch (error) {
      finishStart({error});
    }
  });
  window.addEventListener("pagehide", () => {
    lifetime.abort();
    unsubscribe?.();
    capture?.destroy();
    releaseChannels?.();
    layers?.roads?.dispose();
    layers?.buildings?.dispose();
    map?.remove();
  }, {once: true});
}
