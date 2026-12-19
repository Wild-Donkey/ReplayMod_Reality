import type {Map as GLMap} from "maplibre-gl";
import type {ReplayScene} from "../../render-engine/ReplayScene";
import {legacyMapAnnotationGeometry} from "../../render-engine/AnnotationGeometry";
import {synchronizedPoint} from "../../render-engine/SynchronizedPoint";
import type {Feature, Geometry} from "geojson";
import type {PhotoPoints} from "../../render-engine/PhotoPoints";
import {nativeFootprintGeometry} from "../../render-engine/FootprintDensityPass";
import {getHDRState, watchDisplayHDR} from "../../shared/displayHDR";

const emptyAnnotations = {type: "FeatureCollection" as const, features: []};
const emptyCoordinates = new Float64Array();
const useCoarseFootprint = (footprint: ReplayScene["current"]["footprint"]) =>
  Boolean(footprint?.coarse || footprint?.mode === "line" && !footprint.nativePaths);
const basemapChanged = (before: ReplayScene["current"]["visibility"], after: ReplayScene["current"]["visibility"]) =>
  before.roads !== after.roads || before.buildings !== after.buildings || before.elevation !== after.elevation;
const photoGeometry = new WeakMap<PhotoPoints, Feature<Geometry>>();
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

export function attachNativeViewport(map: GLMap, canvas: HTMLCanvasElement, scene: ReplayScene, onFailure: () => void) {
  const bridge = window.replaymod;
  if (!bridge || !window.replayMapTexture?.receive()) {
    onFailure();
    return () => {};
  }
  let id: string | undefined;
  let opened = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let resize: ReturnType<typeof setTimeout> | undefined;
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
  const move = () => {
    if (!opened || !id) return;
    const {lng, lat} = map.getCenter();
    bridge.moveNativeMap(id, [lng, lat, map.getZoom(), map.getBearing(), map.getPitch()]);
  };
  const received = () => {
    clearTimeout(timeout);
    canvas.dataset.nativeFrame = "ready";
  };
  const start = () => {
    const {clientWidth: width, clientHeight: height} = map.getContainer();
    if (!width || !height) return;
    if (id) bridge.closeNativeMap(id);
    clearTimeout(timeout);
    opened = false;
    lastHeadroom = undefined;
    lastCursor = null;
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
    clearTimeout(resize);
    clearTimeout(viewportTimer);
    resize = setTimeout(start, 120);
  };
  canvas.addEventListener("native-map-frame", received);
  canvas.addEventListener("native-map-failed", onFailure);
  map.on("move", move);
  map.on("moveend", refreshViewport);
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
    map.off("move", move);
    map.off("moveend", refreshViewport);
    map.off("resize", scheduleResize);
    canvas.removeEventListener("native-map-frame", received);
    canvas.removeEventListener("native-map-failed", onFailure);
    if (id) bridge.closeNativeMap(id);
    id = undefined;
  };
}
