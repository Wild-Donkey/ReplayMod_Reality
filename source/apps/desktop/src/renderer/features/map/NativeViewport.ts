import {LngLat, type Map as GLMap} from "maplibre-gl";
import type {ReplayScene} from "../../render-engine/ReplayScene";
import {legacyMapAnnotationGeometry} from "../../render-engine/AnnotationGeometry";
import {synchronizedPoint} from "../../render-engine/SynchronizedPoint";
import type {Feature, Geometry} from "geojson";
import type {PhotoPoints} from "../../render-engine/PhotoPoints";
import {nativeFootprintGeometry} from "../../render-engine/FootprintDensityPass";
import {createNativeMapSession} from "./NativeMapSession";
import {nativeTerrainDefaults} from "../../../shared/nativeMapStyle";
import type {InteractiveMapCamera, NativeTerrainLegendData, NativeTerrainPaint, NativeTerrainRamp} from "../../../shared/interactiveFrame";

import {captureViewport, reprojectViewport} from "./ViewportReprojection";

const emptyAnnotations = {type: "FeatureCollection" as const, features: []};
const emptyCoordinates = new Float64Array();
const useCoarseFootprint = (footprint: ReplayScene["current"]["footprint"]) =>
  Boolean(footprint?.coarse || footprint?.mode === "line" && !footprint.nativePaths);
const photoGeometry = new WeakMap<PhotoPoints, Feature<Geometry>>();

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
  if (!bridge?.nativeMapTransport) {
    onFailure();
    return () => {};
  }
  let resize: ReturnType<typeof setTimeout> | undefined;
  const hdrCanvas = canvas.nextElementSibling as HTMLCanvasElement | null;
  let presented: ReturnType<typeof captureViewport> | undefined;
  const paintCamera = () => {
    if (!presented) return;
    canvas.style.transform = reprojectViewport(map.transform, presented);
    if (hdrCanvas) hdrCanvas.style.transform = canvas.style.transform;
  };
  let lastCursor: readonly [number, number] | null = null;
  const syncCursor = () => {
    const id = session.openedId;
    if (!id) return;
    const point = synchronizedPoint(scene.current, scene.clock.current);
    if (point?.[0] === lastCursor?.[0] && point?.[1] === lastCursor?.[1]) return;
    lastCursor = point ? [point[0], point[1]] : null;
    bridge.updateNativeMapOverlay(id, "cursor", lastCursor ? {type: "FeatureCollection", features: [{
      type: "Feature", properties: {}, geometry: {type: "Point", coordinates: [...lastCursor]},
    }]} : emptyAnnotations);
  };
  let viewportTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshViewport = () => {
    clearTimeout(viewportTimer);
    viewportTimer = setTimeout(() => {
      const id = session.openedId;
      if (!id || map.isMoving()) return;
      const {transit, elevation} = scene.current.visibility;
      if (transit) bridge.selectNativeMapTransit(id);
      if (elevation) bridge.meterNativeMapTerrain(id);
    }, 200);
  };
  const publishCamera = (refresh = false) => {
    const {lng, lat} = map.getCenter();
    const camera: InteractiveMapCamera = [lng, lat, map.getZoom(), map.getBearing(), map.getPitch()];
    canvas.dataset.nativeCameraTarget = camera.join(" ");
    session.move(camera, refresh);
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
    presented = captureViewport(transform);
    for (const surface of hdrCanvas ? [canvas, hdrCanvas] : [canvas]) {
      surface.style.width = `${width}px`;
      surface.style.height = `${height}px`;
      surface.style.transformOrigin = "0 0";
    }
    paintCamera();
  };
  const session = createNativeMapSession(bridge, canvas, scene, {
    annotations: featureGeometry,
    extraAnnotationsChanged: (before, after) => before.photos !== after.photos ||
      before.visibility.trajectory !== after.visibility.trajectory,
    onFrame: received,
    onFailure,
    onOpen(id, initial) {
      const {visibility, footprint} = scene.current;
      refreshViewport();
      if (initial.visibility.transit !== visibility.transit) bridge.setNativeMapTransitVisible(id, visibility.transit);
      const coordinates = visibility.trajectory ? nativeFootprintGeometry(footprint) : undefined;
      if (coordinates) bridge.updateNativeMapFootprints(id, coordinates, useCoarseFootprint(footprint));
      move();
      syncCursor();
    },
    onScene(id, before, snapshot) {
      const {visibility} = snapshot;
      syncCursor();
      if (before.visibility.transit !== visibility.transit) bridge.setNativeMapTransitVisible(id, visibility.transit);
      if (visibility.transit && !before.visibility.transit || visibility.elevation && !before.visibility.elevation) refreshViewport();
      const shown = visibility.trajectory ? nativeFootprintGeometry(snapshot.footprint) : undefined;
      const prior = before.visibility.trajectory ? nativeFootprintGeometry(before.footprint) : undefined;
      const coarse = useCoarseFootprint(snapshot.footprint);
      if (shown !== prior || shown && coarse !== useCoarseFootprint(before.footprint)) {
        bridge.updateNativeMapFootprints(id, shown ?? emptyCoordinates, coarse);
      }
    },
  });
  const start = () => {
    const {clientWidth: width, clientHeight: height} = map.getContainer();
    if (!width || !height) return;
    lastCursor = null;
    lastPaint = undefined;
    onTerrain(null);
    delete canvas.dataset.nativeFrame;
    session.open(width, height);
  };
  const scheduleResize = () => {
    paintCamera();
    clearTimeout(resize);
    clearTimeout(viewportTimer);
    resize = setTimeout(start, 120);
  };
  if (map.isMoving()) moveStart();
  map.on("movestart", moveStart);
  map.on("move", move);
  map.on("moveend", moveEnd);
  map.on("resize", scheduleResize);
  const unsubscribeClock = scene.clock.subscribe(syncCursor);
  start();
  return () => {
    unsubscribeClock();
    clearTimeout(resize);
    clearTimeout(viewportTimer);
    delete canvas.dataset.nativeCameraTarget;
    delete canvas.dataset.nativeCameraMoving;
    map.off("movestart", moveStart);
    map.off("move", move);
    map.off("moveend", moveEnd);
    map.off("resize", scheduleResize);
    session.dispose();
    for (const surface of hdrCanvas ? [canvas, hdrCanvas] : [canvas]) {
      surface.style.transform = surface.style.transformOrigin = surface.style.width = surface.style.height = "";
    }
  };
}
