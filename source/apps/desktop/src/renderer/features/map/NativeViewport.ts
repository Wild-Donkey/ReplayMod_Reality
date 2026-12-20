import {LngLat, type Map as GLMap} from "maplibre-gl";
import type {ReplayScene} from "../../render-engine/ReplayScene";
import {legacyMapAnnotationGeometry} from "../../render-engine/AnnotationGeometry";
import {synchronizedPoint} from "../../render-engine/SynchronizedPoint";
import type {Feature, Geometry} from "geojson";
import type {PhotoPoints} from "../../render-engine/PhotoPoints";
import {nativeFootprintGeometry} from "../../render-engine/FootprintDensityPass";
import {getHDRState, watchDisplayHDR} from "../../shared/displayHDR";
import {nativeTerrainDefaults} from "../../../shared/nativeMapStyle";
import type {InteractiveMapCamera, NativeTerrainLegendData, NativeTerrainPaint, NativeTerrainRamp} from "../../../shared/interactiveFrame";

const emptyAnnotations = {type: "FeatureCollection" as const, features: []};
const emptyCoordinates = new Float64Array();
const useCoarseFootprint = (footprint: ReplayScene["current"]["footprint"]) =>
  Boolean(footprint?.coarse || footprint?.mode === "line" && !footprint.nativePaths);
const basemapChanged = (before: ReplayScene["current"]["visibility"], after: ReplayScene["current"]["visibility"]) =>
  before.roads !== after.roads || before.buildings !== after.buildings || before.elevation !== after.elevation;
const photoGeometry = new WeakMap<PhotoPoints, Feature<Geometry>>();
// Project the flat Mercator plane into CSS pixels, retaining the perspective divide.
function mercatorToPixels(transform: GLMap["transform"]) {
  const m = transform.getProjectionDataForCustomLayer(false).mainMatrix;
  const pixelX = transform.width / 2, pixelY = transform.height / 2;
  return new DOMMatrix([
    pixelX * (m[0] + m[3]), pixelY * (m[3] - m[1]), 0, m[3],
    pixelX * (m[4] + m[7]), pixelY * (m[7] - m[5]), 0, m[7],
    0, 0, 1, 0,
    pixelX * (m[12] + m[15]), pixelY * (m[15] - m[13]), 0, m[15],
  ]);
}

const featuresChanged = (before: ReplayScene["current"], after: ReplayScene["current"]) =>
  before.annotationGeometry !== after.annotationGeometry || before.photos !== after.photos ||
  before.visibility.annotations !== after.visibility.annotations || before.visibility.trajectory !== after.visibility.trajectory;

function featureGeometry({visibility, annotationGeometry, photos}: ReplayScene["current"]) {
  const routes = visibility.annotations ? legacyMapAnnotationGeometry(annotationGeometry) : emptyAnnotations;
  if (!visibility.trajectory || !photos?.length) return routes;
  let feature = photoGeometry.get(photos);
  if (!feature) {
    const positions = photos.attributes.getPosition.value;
    const coordinates = Array.from({length: photos.length}, (_, index) => [positions[index * 2], positions[index * 2 + 1]]);
    feature = {type: "Feature", properties: {role: "photo"}, geometry: {type: "MultiPoint", coordinates}};
    photoGeometry.set(photos, feature);
  }
  return {...routes, features: [...routes.features, feature]};
}

function readRamp(expression: readonly unknown[] | null, fallback: NativeTerrainRamp): NativeTerrainRamp {
  if (!expression || expression.length < 7 || expression.length % 2 !== 1) return fallback;
  const ramp: [number, string][] = [];
  for (let index = 3; index < expression.length; index += 2) {
    const [value, color] = [expression[index], expression[index + 1]];
    if (typeof value !== "number" || !Number.isFinite(value) || typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) return fallback;
    ramp.push([value, color]);
  }
  return ramp;
}

export function attachNativeViewport(map: GLMap, canvas: HTMLCanvasElement, scene: ReplayScene,
    onFailure: () => void, onTerrain: (ramps: NativeTerrainLegendData | null) => void) {
  const bridge = window.replaymod;
  if (!bridge || !window.replayMapTexture?.receive()) {
    onFailure();
    return () => {};
  }
  let id: string | undefined;
  let opened = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let resize: ReturnType<typeof setTimeout> | undefined;
  const hdrCanvas = canvas.nextElementSibling as HTMLCanvasElement | null;
  let presented: {longitude: number; projection: DOMMatrix} | undefined;
  const paintCamera = () => {
    if (!presented) return;
    // Use the nearest wrapped world when the input camera crosses the antimeridian.
    const worldOffset = Math.round((map.getCenter().lng - presented.longitude) / 360);
    const matrix = mercatorToPixels(map.transform).translateSelf(worldOffset, 0).multiplySelf(presented.projection);
    canvas.style.transform = matrix.toString();
    if (hdrCanvas) hdrCanvas.style.transform = canvas.style.transform;
  };
  let previous = scene.current;
  let lastCursor: readonly [number, number] | null = null;
  const syncCursor = () => {
    if (!opened || !id) return;
    const point = synchronizedPoint(scene.current, scene.clock.current);
    if (point?.[0] === lastCursor?.[0] && point?.[1] === lastCursor?.[1]) return;
    lastCursor = point ? [point[0], point[1]] : null;
    bridge.updateNativeMapOverlay(id, "cursor", lastCursor ? {type: "FeatureCollection", features: [{
      type: "Feature", properties: {}, geometry: {type: "Point", coordinates: [...lastCursor]},
    }]} : emptyAnnotations);
  };
  let lastHeadroom: number | undefined;
  const syncHDR = () => {
    if (!opened || !id) return;
    const {active, headroom} = getHDRState();
    const next = active ? Math.min(16, Math.max(1, headroom)) : 1;
    if (next === lastHeadroom) return;
    lastHeadroom = next;
    bridge.setNativeMapHDRHeadroom(id, next);
  };
  let viewportTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshViewport = () => {
    clearTimeout(viewportTimer);
    viewportTimer = setTimeout(() => {
      if (!opened || !id || map.isMoving()) return;
      const {transit, elevation} = scene.current.visibility;
      if (transit) bridge.selectNativeMapTransit(id);
      if (elevation) bridge.meterNativeMapTerrain(id);
    }, 200);
  };
  const publishCamera = (refresh = false) => {
    const {lng, lat} = map.getCenter();
    const camera: InteractiveMapCamera = [lng, lat, map.getZoom(), map.getBearing(), map.getPitch()];
    canvas.dataset.nativeCameraTarget = camera.join(" ");
    if (opened && id) bridge.moveNativeMap(id, camera, refresh);
  };
  const moveStart = () => {
    canvas.dataset.nativeCameraMoving = "true";
  };
  const move = () => {
    paintCamera();
    publishCamera();
  };
  const moveEnd = () => {
    delete canvas.dataset.nativeCameraMoving;
    publishCamera(true);
    refreshViewport();
  };
  let lastPaint: string | undefined;
  const received = () => {
    clearTimeout(timeout);
    canvas.dataset.nativeFrame = "ready";
    const paint = canvas.dataset.terrainPaint;
    if (paint !== lastPaint) {
      lastPaint = paint;
      const terrain = paint ? JSON.parse(paint) as NativeTerrainPaint : null;
      onTerrain(terrain ? {
        land: readRamp(terrain.land, nativeTerrainDefaults.land),
        ocean: readRamp(terrain.ocean, nativeTerrainDefaults.ocean),
        landRange: terrain.landRange,
        depthRange: terrain.depthRange,
      } : null);
    }
    const camera = canvas.dataset.frameCamera?.split(" ").map(Number);
    if (camera?.length !== 5 || !camera.every(Number.isFinite)) return;
    const [lng, lat, zoom, bearing, pitch] = camera;
    const {width, height} = hdrCanvas && !hdrCanvas.hidden ? hdrCanvas : canvas;
    const transform = map.transform.clone();
    transform.resize(width, height, false);
    transform.setZoom(zoom);
    transform.setCenter(new LngLat(lng, lat));
    transform.setBearing(bearing);
    transform.setPitch(pitch);
    // Always reproject from the delivered frame's camera to avoid accumulating drift.
    presented = {longitude: lng, projection: mercatorToPixels(transform).inverse()};
    for (const surface of hdrCanvas ? [canvas, hdrCanvas] : [canvas]) {
      surface.style.width = `${width}px`;
      surface.style.height = `${height}px`;
      surface.style.transformOrigin = "0 0";
    }
    paintCamera();
  };
  const start = () => {
    const {clientWidth: width, clientHeight: height} = map.getContainer();
    if (!width || !height) return;
    if (id) bridge.closeNativeMap(id);
    clearTimeout(timeout);
    opened = false;
    lastHeadroom = undefined;
    lastCursor = null;
    lastPaint = undefined;
    onTerrain(null);
    delete canvas.dataset.nativeFrame;
    const next = `replay-map-${crypto.randomUUID()}`;
    id = canvas.id = next;
    const snapshot = scene.current;
    timeout = setTimeout(onFailure, 20_000);
    void bridge.openNativeMap(next, width, height, snapshot.visibility, featureGeometry(snapshot)).then(available => {
      if (id !== next) return;
      if (!available) { onFailure(); return; }
      opened = true;
      if (basemapChanged(snapshot.visibility, scene.current.visibility)) {
        bridge.setNativeMapBasemapVisibility(next, scene.current.visibility);
      }
      refreshViewport();
      if (snapshot.visibility.transit !== scene.current.visibility.transit) {
        bridge.setNativeMapTransitVisible(next, scene.current.visibility.transit);
      }
      if (scene.current.visibility.trajectory) {
        const coordinates = nativeFootprintGeometry(scene.current.footprint);
        if (coordinates) bridge.updateNativeMapFootprints(next, coordinates, useCoarseFootprint(scene.current.footprint));
      }
      if (featuresChanged(snapshot, scene.current)) {
        bridge.updateNativeMapAnnotations(next, featureGeometry(scene.current));
      }
      move();
      syncHDR();
      syncCursor();
    }).catch(error => {
      if (id !== next) return;
      console.warn("Native main map unavailable", error);
      onFailure();
    });
  };
  const scheduleResize = () => {
    paintCamera();
    clearTimeout(resize);
    clearTimeout(viewportTimer);
    resize = setTimeout(start, 120);
  };
  canvas.addEventListener("native-map-frame", received);
  canvas.addEventListener("native-map-failed", onFailure);
  if (map.isMoving()) moveStart();
  map.on("movestart", moveStart);
  map.on("move", move);
  map.on("moveend", moveEnd);
  map.on("resize", scheduleResize);
  const stopWatchingHDR = watchDisplayHDR(syncHDR);
  const unsubscribeClock = scene.clock.subscribe(syncCursor);
  const unsubscribe = scene.subscribe(snapshot => {
    const before = previous;
    previous = snapshot;
    const {visibility} = snapshot;
    syncCursor();
    if (before.visibility.transit !== visibility.transit) {
      if (opened && id) bridge.setNativeMapTransitVisible(id, visibility.transit);
      if (visibility.transit) refreshViewport();
    }
    if (opened && id) {
      if (basemapChanged(before.visibility, visibility)) {
        bridge.setNativeMapBasemapVisibility(id, visibility);
        if (!before.visibility.elevation && visibility.elevation) refreshViewport();
      }
      if (featuresChanged(before, snapshot)) bridge.updateNativeMapAnnotations(id, featureGeometry(snapshot));
      const shown = visibility.trajectory ? nativeFootprintGeometry(snapshot.footprint) : undefined;
      const prior = before.visibility.trajectory ? nativeFootprintGeometry(before.footprint) : undefined;
      const coarse = useCoarseFootprint(snapshot.footprint);
      if (shown !== prior || shown && coarse !== useCoarseFootprint(before.footprint)) {
        bridge.updateNativeMapFootprints(id, shown ?? emptyCoordinates, coarse);
      }
    }
  });
  start();
  return () => {
    unsubscribe();
    unsubscribeClock();
    stopWatchingHDR();
    clearTimeout(resize);
    clearTimeout(timeout);
    clearTimeout(viewportTimer);
    delete canvas.dataset.nativeCameraTarget;
    delete canvas.dataset.nativeCameraMoving;
    map.off("movestart", moveStart);
    map.off("move", move);
    map.off("moveend", moveEnd);
    map.off("resize", scheduleResize);
    canvas.removeEventListener("native-map-frame", received);
    canvas.removeEventListener("native-map-failed", onFailure);
    for (const surface of hdrCanvas ? [canvas, hdrCanvas] : [canvas]) {
      surface.style.transform = surface.style.transformOrigin = surface.style.width = surface.style.height = "";
    }
    if (id) bridge.closeNativeMap(id);
    id = undefined;
  };
}
