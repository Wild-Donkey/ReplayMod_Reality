import { isEditableTarget } from "../../shared/keyboard";
import {createPublicBasemap, publicBasemapStyle} from "./PublicBasemap";
import {attachNativeViewport} from "./NativeViewport";
import { addLightPollutionLayer, defaultLightPollutionExposure, lightPollutionColorKey, lightPollutionGray, lightPollutionSource, lightPollutionZones, type LightPollutionMeter } from "../astronomy/lightPollution";
import { AstronomyOverlay } from "../astronomy/AstronomyOverlay";
import { NativeAstronomyOverlay } from "../astronomy/NativeAstronomyOverlay";
import type { AstronomyMapState, ObservationPoint } from "../astronomy/astronomy";
import { nativeFootprintGeometry, type FootprintDensityData } from "../../render-engine/FootprintDensityPass";
import { FootprintDensity, footprintRadius } from "./footprintDensity";
import { FOOTPRINT_BREAK_DURATION, footprintPathsInView } from "../../render-engine/FootprintGeometry";
import { FootprintLodQueue } from "./FootprintLodQueue";
import type { FootprintLod } from "../../../shared/footprintLod";
import { cachedMapRequest, readCached, writeCached } from "../../shared/cache";
import { loadMapBytes } from "../../shared/mapResource";
import { AnnotationLabels } from "../annotations/AnnotationLabels";
import type { AnnotationProject, MapCoordinate } from "../../../../../../packages/data/src";
import type { FeatureCollection, Geometry } from "geojson";
import {AIRPORT_MIN_ZOOM} from "../../../shared/nativeMapStyle";
import { visibleAnnotations } from "../annotations/annotations";
import { FormEvent, useEffect, useMemo, useRef, useState } from "react";
import maplibregl from "maplibre-gl";
import { installMapScrollInput } from "./mapScrollInput";
import {findNearestMapPoint, POINT_HIT_RADIUS} from "./nearestMapPoint";
import type { MapLanguage } from "../../../shared/settings";
import { TRANSIT_MIN_ZOOM, TRANSIT_NETWORKS } from "../../../shared/transitTiles";
import { createPortal } from "react-dom";
import type { PointDataset } from "../../../../../../packages/data/src";
import "maplibre-gl/dist/maplibre-gl.css";

import { useHDRState } from "../../shared/displayHDR";
import { replayPhotoPoints } from "../../render-engine/PhotoPoints";
import {photoPointRadiusStops} from "../../../shared/mapPhotoStyle";
import { presentHDR } from "../../shared/hdr";
import { sampleTerrainProfile, type TerrainProfilePoint } from "./elevation";
import { TerrainLegend } from "./TerrainLegend";
import type { TerrainAppearance } from "./terrainExposure";
import { RoadOverlay } from "./RoadOverlay";
import { BuildingHeightOverlay } from "./BuildingHeightOverlay";
import type { ReplayCamera } from "../../render-engine/ReplayCamera";
import { loadLocalAirportLayers, type Airport } from "./airports";
import { applyMapLayerVisibility } from "../../render-engine/MapLayerVisibility";
import { RenderChannelRegistry } from "../../render-engine/RenderChannelRegistry";
import { registerStyleRenderChannels } from "../../render-engine/MapRenderChannels";
import { legacyMapAnnotationGeometry } from "../../render-engine/AnnotationGeometry";
import type { ReplayScene } from "../../render-engine/ReplayScene";
import type { FlightRouteSegment } from "./flights";

const FOOTPRINT_SOURCE_ID = "footprint-points";
const FOOTPRINT_LAYER_ID = "footprint-points-circle";
const FALLBACK_ROUTE_SOURCE_ID = "footprint-route";
const FALLBACK_ROUTE_LAYER_ID = "footprint-route-line";
const PHOTO_SOURCE_ID = "photo-points";
const PHOTO_LAYER_ID = "photo-points-circle";
const KEYBOARD_PAN_SPEED = 680;
const airportDisplayName = (airport: Airport, language: MapLanguage) => {
  const browserIsChinese = /^zh\b/i.test(navigator.languages?.[0] ?? navigator.language);
  const useChinese = language === "zh" ||
    (language === "auto" && browserIsChinese) ||
    (language === "local" && airport.country === "CN");
  return useChinese && airport.nameZh ? airport.nameZh : airport.name;
};

const airportGeoJson = (language: MapLanguage): FeatureCollection => {
  const airports = new Map<string, Airport>();
  for (const layer of loadLocalAirportLayers()) {
    for (const airport of layer.airports) {
      const key = airport.icao || airport.iata || `${airport.latitude},${airport.longitude}`;
      const previous = airports.get(key);
      airports.set(key, previous && !airport.nameZh && previous.nameZh
        ? { ...airport, nameZh: previous.nameZh }
        : airport);
    }
  }
  return {
    type: "FeatureCollection",
    features: [...airports.values()].map(airport => ({
      type: "Feature",
      properties: {
        kind: airport.kind,
        name: airportDisplayName(airport, language),
        code: airport.iata || airport.icao,
      },
      geometry: { type: "Point", coordinates: [airport.longitude, airport.latitude] },
    })),
  };
};

let nextFootprintSessionId = 0;

const toMultiPoint = (flatCoordinates: ArrayLike<number>) => {
  const coordinates: [number, number][] = [];

  for (let index = 0; index < flatCoordinates.length; index += 2) {
    coordinates.push([
      flatCoordinates[index],
      flatCoordinates[index + 1],
    ]);
  }

  return {
    type: "Feature" as const,
    properties: {},
    geometry: {
      type: "MultiPoint" as const,
      coordinates,
    },
  };
};

// Gap-split, 0.25/0.5/0.25 smoothed footprint paths, shared by the GPU
// density layer and its no-float-target MapLibre fallback.
const toFootprintRoutePaths = (
  flatCoordinates: ArrayLike<number>,
  timestamps: ArrayLike<number>,
): [number, number][][] => {
  const count = Math.min(timestamps.length, Math.floor(flatCoordinates.length / 2));
  const rawSegments: [number, number][][] = [];
  let segment: [number, number][] = [];

  for (let index = 0; index < count; index += 1) {
    if (
      index > 0 &&
      timestamps[index] - timestamps[index - 1] > FOOTPRINT_BREAK_DURATION
    ) {
      if (segment.length > 1) rawSegments.push(segment);
      segment = [];
    }
    segment.push([
      flatCoordinates[index * 2],
      flatCoordinates[index * 2 + 1],
    ]);
  }
  if (segment.length > 1) rawSegments.push(segment);

  return rawSegments.map(points => points.map((point, index) => {
    if (index === 0 || index === points.length - 1) return point;
    const previous = points[index - 1];
    const next = points[index + 1];
    return [
      previous[0] * 0.25 + point[0] * 0.5 + next[0] * 0.25,
      previous[1] * 0.25 + point[1] * 0.5 + next[1] * 0.25,
    ] as [number, number];
  }));
};



const pickMapAnnotationId = (map: maplibregl.Map, point: {x: number; y: number}, scene: ReplayScene, routesOnly = false): string | null => {
  if (!scene.current.visibility.annotations) return null;
  const bounds = map.getCanvas().getBoundingClientRect();
  const picked = scene.picking.pick({viewId: "map", target: "annotation", x: bounds.left + point.x, y: bounds.top + point.y, radius: 5});
  if (picked?.kind === "annotation" && (!routesOnly || (picked.object as {geometry?: {type?: string}})?.geometry?.type === "LineString")) return picked.annotationId ?? null;
  const layers = (routesOnly ? ["annotation-routes"] : ["annotation-points", "annotation-routes"]).filter(id => map.getLayer(id));
  const feature = layers.length ? map.queryRenderedFeatures([[point.x - 5, point.y - 5], [point.x + 5, point.y + 5]], {layers})[0] : undefined;
  const id = feature?.properties?.id;
  return id && id !== "draft" ? String(id) : null;
};

interface MapViewportProps {
  scene: ReplayScene;
  legendContainer: HTMLDivElement | null;
  annotations: AnnotationProject;
  annotationSelectedId: string | null;
  annotationFocus: {id:string;sequence:number}|null;
  onAnnotationElevationProfile: (profile:TerrainProfilePoint[]|null|undefined)=>void;
  onAnnotationSelect: (id:string|null)=>void;
  onAnnotationFocus: (id:string)=>void;
  astronomy: AstronomyMapState | null;
  onObservationSelect: (point: ObservationPoint) => void;
  drawMode: "select"|"point"|"route";
  onDrawCoordinate: (coordinate:MapCoordinate)=>void;
  onFinishRoute: ()=>void;
  onCancelDrawing: ()=>void;
  onMoveAnnotationCoordinate: (id:string,index:number,coordinate:MapCoordinate)=>void;
  apiKey: string;
  mapLanguage: MapLanguage;
  buildingCacheLimitMB: number;
  onClearKey: () => void;
  onPointSelect: (timestamp: number) => void;
  onPointerLocation: (location: TerrainProfilePoint | null) => void;
  pointDataset: PointDataset | null;
  flightRoutes: readonly (readonly [number, number])[][];
  flightRouteSegments: readonly FlightRouteSegment[];
  /** 已确认航班涉及的机场坐标（数据层已按机场去重），小比例尺下绘制端点光点。 */
  flightAirports: readonly (readonly [number, number])[];
  onMapViewStateChange?: (viewState: ReplayCamera) => void;
}

export function MapViewport({
  scene,
  legendContainer,
  annotations, annotationSelectedId, annotationFocus, onAnnotationElevationProfile, onAnnotationSelect, onAnnotationFocus,
  astronomy, onObservationSelect,
  drawMode, onDrawCoordinate, onFinishRoute, onCancelDrawing, onMoveAnnotationCoordinate,
  apiKey,
  mapLanguage,
  buildingCacheLimitMB,
  onClearKey,
  onPointSelect,
  onPointerLocation,
  pointDataset,
  flightRoutes,
  flightRouteSegments,
  flightAirports,
  onMapViewStateChange,
}: MapViewportProps) {
  const astronomyActive = astronomy !== null;
  const [lightPollutionExposure, setLightPollutionExposure] = useState(defaultLightPollutionExposure);
  const lightPollutionMeter = useRef<LightPollutionMeter>({}).current;
  const restoreCameraRef = useRef(Boolean(readCached("map-camera", null)));
  const [terrainAppearance,setTerrainAppearance] = useState<TerrainAppearance | null>(null);
  const [elevationUnavailable, setElevationUnavailable] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const footprintDensityRef = useRef<FootprintDensity | null>(null);
  const footprintLodRef = useRef<FootprintLod>("points");
  const buildingOverlayRef=useRef<BuildingHeightOverlay|null>(null);
  const buildingCacheLimitRef=useRef(buildingCacheLimitMB);
  const renderedFootprint = useMemo(() => {
    if (!pointDataset || !flightRouteSegments.length) return {
      coordinates: pointDataset?.footprintCoordinates ?? [],
      timestamps: pointDataset?.footprintTimestamps ?? [],
    };
    const ranges = [...flightRouteSegments]
      .map(segment => [segment.startTime, segment.endTime] as const)
      .sort((a, b) => a[0] - b[0]);
    const coordinates: number[] = [];
    const timestamps: number[] = [];
    let rangeIndex = 0;
    const count = Math.min(pointDataset.footprintTimestamps.length,
      Math.floor(pointDataset.footprintCoordinates.length / 2));
    for (let index = 0; index < count; index += 1) {
      const timestamp = pointDataset.footprintTimestamps[index];
      while (rangeIndex < ranges.length && timestamp > ranges[rangeIndex][1]) rangeIndex += 1;
      const range = ranges[rangeIndex];
      if (range && timestamp >= range[0] && timestamp <= range[1]) continue;
      coordinates.push(pointDataset.footprintCoordinates[index * 2], pointDataset.footprintCoordinates[index * 2 + 1]);
      timestamps.push(timestamp);
    }
    return {coordinates, timestamps};
  }, [pointDataset, flightRouteSegments]);
  const [status, setStatus] = useState<"loading" | "ready" | "error" | "graphics-error">(
    "loading",
  );
  const [errorMessage, setErrorMessage] = useState("");
  const [transitStatus, setTransitStatus] = useState("");
  const hdrActive = useHDRState().active;
  const nativeCanvas = useRef<HTMLCanvasElement>(null);
  const [nativeFailed, setNativeFailed] = useState(false);
  const nativeBasemap = window.replaymod?.nativeMainMap === true;
  const nativeUnavailable = nativeFailed || (window.replaymod?.nativeMainMapRequired && !nativeBasemap);
  useEffect(() => {
    scene.setNativeMapFeatures(nativeBasemap || window.replaymod?.nativeMainMapRequired === true);
    return () => scene.setNativeMapFeatures(false);
  }, [nativeBasemap, scene]);
  useEffect(() => {
    scene.setPhotos(status === "ready" && pointDataset && (!hdrActive || nativeBasemap) ? replayPhotoPoints(pointDataset.photoCoordinates) : null);
    return () => scene.setPhotos(null);
  }, [scene, status, pointDataset, hdrActive, nativeBasemap]);
  const [footprint, setFootprint] = useState<FootprintDensityData | null>(null);
  useEffect(() => {
    scene.setFootprint(status === "ready" && pointDataset && (!hdrActive || nativeBasemap) ? footprint : null);
    return () => scene.setFootprint(null);
  }, [scene, status, pointDataset, hdrActive, nativeBasemap, footprint]);

  useEffect(()=>{
    const route=annotations.nodes.find(node=>node.id===annotationSelectedId&&node.kind==="route");
    if(!route || !apiKey){onAnnotationElevationProfile(null);return;}
    const controller=new AbortController();
    onAnnotationElevationProfile(undefined);
    sampleTerrainProfile(route.coordinates,apiKey,controller.signal).then(profile=>{if(!controller.signal.aborted)onAnnotationElevationProfile(profile);}).catch(error=>{if(!controller.signal.aborted){console.warn("路线海拔采样失败",error);onAnnotationElevationProfile(null);}});
    return()=>controller.abort();
  },[annotations,annotationSelectedId,apiKey,onAnnotationElevationProfile]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    setStatus("loading");
    setErrorMessage("");
    if (nativeUnavailable) {
      setErrorMessage("无法启动 C++ 地图渲染器。请检查 Windows 原生地图组件后重新启动。");
      setStatus("error");
      return;
    }
    let baseStyleReady = false;
    let roadOverlay: RoadOverlay | null = null;
    let buildingOverlay: BuildingHeightOverlay | null = null;
    const camera = readCached<{center: [number, number]; zoom: number; bearing: number; pitch: number} | null>("map-camera", null);
    setElevationUnavailable(false);
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        container, style: nativeBasemap || !apiKey ? {version:8, sources:{}, layers:[]} : publicBasemapStyle(apiKey),
        center: [104.2, 35.8], zoom: 2.4, ...camera,
        transformRequest: cachedMapRequest, attributionControl: false,
        localIdeographFontFamily: '"Microsoft YaHei UI", "Microsoft YaHei", sans-serif',
      });
    } catch (error) {
      container.replaceChildren();
      console.error("Map renderer initialization failed", error);
      setStatus("graphics-error");
      return;
    }
    const channels = new RenderChannelRegistry(scene);
    const elevationController = new AbortController();
    const publishCamera = () => {
      const center = map.getCenter();
      onMapViewStateChange?.({longitude:center.lng,latitude:center.lat,zoom:map.getZoom(),bearing:map.getBearing(),pitch:map.getPitch()});
    };
    publishCamera();
    map.on("move", publishCamera);
    const hdr = nativeBasemap ? undefined : presentHDR(map.getCanvas());
    if (hdr) map.on("render", hdr.render);
    const basemap = map;
    let detachNative: (() => void) | undefined;
    // Configure the visible layers before the first tile/glyph requests, rather
    // than waiting for a fully rendered provider style we immediately replace.
    basemap.once("style.load", () => {
      baseStyleReady = true;
      mapRef.current = map;
      if (nativeBasemap && nativeCanvas.current) {
        const canvas = nativeCanvas.current;
        detachNative = attachNativeViewport(map, canvas, scene, () => setNativeFailed(true));
        setStatus("ready");
        return;
      }
      if (!apiKey) { setStatus("ready"); return; }
      const publicMap = createPublicBasemap(basemap,apiKey,elevationController.signal,{
        language:mapLanguage,buildingCacheLimitMB:buildingCacheLimitRef.current,
        onAppearance:setTerrainAppearance,onUnavailable:()=>setElevationUnavailable(true),
        onRaw:raw=>{
          if (!raw || elevationController.signal.aborted) return;
          channels.register({id:"map/raw-terrain",group:"elevation",setVisible:visible=>raw.setVisible(visible),dispose:()=>raw.dispose()});
        },
      });
      roadOverlay=publicMap.roads;buildingOverlay=publicMap.buildings;
      buildingOverlayRef.current=buildingOverlay;
      const roads=roadOverlay,buildings=buildingOverlay;
      if (roads) channels.register({id:"map/roads",group:"roads",setVisible:visible=>roads.setVisible(visible),dispose:()=>roads.dispose()});
      if (buildings) channels.register({id:"map/building-height",group:"buildings",setVisible:visible=>buildings.setVisible(visible),dispose:()=>buildings.dispose()});
      setStatus("ready");
      void publicMap.ready.catch(()=>{});
    });
    basemap.on("error", event => {
      if ("sourceId" in event && (event.sourceId === "elevation-glass" || event.sourceId === "ocean-elevation-glass")) setElevationUnavailable(true);
    });
    const saveCamera = () => {
      const center = map.getCenter();
      writeCached("map-camera", { center: [center.lng, center.lat], zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch() });
    };
    map.on("moveend", saveCamera);
    // MapLibre defaults: trackpad 1/100, wheel 1/450, touch scale 1.
    map.scrollZoom.setZoomRate(2 / 100);
    map.scrollZoom.setWheelZoomRate(2 / 450);
    map.touchZoomRotate.setZoomRate(2);
    map.dragPan.enable();
    map.dragRotate.disable();
    map.boxZoom.disable();
    map.doubleClickZoom.disable();

    const stopScrollInput = installMapScrollInput(map);

    map.addControl(
      new maplibregl.NavigationControl({
        showCompass: true,
        showZoom: true,
        visualizePitch: true,
      }),
      "top-right",
    );

    basemap.on("error", (event) => {
      if (!baseStyleReady) {
        setStatus("error");
        setErrorMessage(event.error?.message ?? "地图服务连接失败");
      }
    });

    return () => {
      detachNative?.();
      stopScrollInput();
      elevationController.abort();
      channels.destroy();
      if (hdr) map.off("render", hdr.render);
      map.off("move", publishCamera);
      hdr?.dispose();
      footprintDensityRef.current = null;
      if(buildingOverlayRef.current===buildingOverlay)buildingOverlayRef.current=null;
      mapRef.current = null;
      map.remove();
    };
  }, [apiKey, mapLanguage, nativeBasemap, nativeUnavailable, onMapViewStateChange, scene]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== "ready" || !astronomyActive || nativeBasemap) return;
    const stopExposure = addLightPollutionLayer(map, setLightPollutionExposure, lightPollutionMeter);
    // Let terrain show through the light pollution tiles when both are enabled.
    let opacity: number | undefined;
    const syncOpacity = () => {
      const next = scene.current.visibility.elevation ? 0.65 : 1;
      if (opacity === next) return;
      map.setPaintProperty(lightPollutionSource, "color-relief-opacity", next);
      opacity = next;
    };
    const unsubscribe = scene.subscribe(syncOpacity);
    syncOpacity();
    return () => {
      unsubscribe();
      stopExposure();
      if (mapRef.current !== map) return;
      if (map.getLayer(lightPollutionSource)) map.removeLayer(lightPollutionSource);
      if (map.getSource(lightPollutionSource)) map.removeSource(lightPollutionSource);
    };
  }, [astronomyActive, nativeBasemap, status, lightPollutionMeter, scene]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== "ready" || !nativeBasemap || !astronomyActive || !apiKey) return;
    const controller = new AbortController();
    const sourceIds = new Map<string, string>();
    const layerIds: string[] = [];
    void loadMapBytes(publicBasemapStyle(apiKey), controller.signal).then(bytes => {
      controller.signal.throwIfAborted();
      const style = JSON.parse(new TextDecoder().decode(bytes)) as maplibregl.StyleSpecification;
      for (const layer of style.layers) {
        if (layer.type !== "fill" || layer["source-layer"] !== "water" || /shadow/i.test(layer.id)) continue;
        const source = style.sources[layer.source];
        if (source?.type !== "vector") continue;
        let id = sourceIds.get(layer.source);
        if (!id) {
          id = `astronomy-water-source-${sourceIds.size}`;
          map.addSource(id, source);
          sourceIds.set(layer.source, id);
        }
        const layerId = `astronomy-water-mask-${layerIds.length}`;
        map.addLayer({...layer, id: layerId, source: id, layout: {visibility: "visible"}, paint: {"fill-opacity": 0}});
        layerIds.push(layerId);
      }
    }).catch(error => {
      if (!controller.signal.aborted) console.warn("天文水域遮罩载入失败", error);
    });
    return () => {
      controller.abort();
      if (mapRef.current !== map) return;
      for (const id of layerIds) if (map.getLayer(id)) map.removeLayer(id);
      for (const id of sourceIds.values()) if (map.getSource(id)) map.removeSource(id);
    };
  }, [apiKey, astronomyActive, nativeBasemap, status]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== "ready") return;
    const airportData = airportGeoJson(mapLanguage);
    const airports = airportData.features;
    let visible = scene.current.visibility.airports;
    const registry = new RenderChannelRegistry(scene);
    const canvas = nativeBasemap ? nativeCanvas.current : null;
    if (canvas) {
      const empty: FeatureCollection = {type: "FeatureCollection", features: []};
      let session: string | undefined;
      let published: boolean | undefined;
      const update = () => {
        if (canvas.dataset.nativeFrame !== "ready" || (session === canvas.id && published === visible)) return;
        session = canvas.id;
        published = visible;
        window.replaymod?.updateNativeMapOverlay(session, "airports", visible ? airportData : empty);
      };
      canvas.addEventListener("native-map-frame", update);
      registry.register({
        id: "map/airports", group: "airports",
        setVisible: value => { visible = value; update(); },
        dispose: () => canvas.removeEventListener("native-map-frame", update),
      });
      return () => registry.destroy();
    }
    let markers: maplibregl.Marker[] = [];
    const update = () => {
      markers.forEach(marker => marker.remove());
      markers = [];
      if (!visible || map.getZoom() < AIRPORT_MIN_ZOOM) return;
      const bounds = map.getBounds();
      for (const feature of airports) {
        if (feature.geometry.type !== "Point") continue;
        const [longitude, latitude] = feature.geometry.coordinates;
        if (!bounds.contains([longitude, latitude])) continue;
        const element = document.createElement("div");
        Object.assign(element.style, {
          display: "flex", flexDirection: "column", alignItems: "center",
          color: "#e9f4ff", font: "600 12px/1.15 sans-serif",
          textShadow: "0 1px 2px #08111c, 0 0 3px #08111c",
          whiteSpace: "nowrap", pointerEvents: "none", zIndex: "101",
        });
        const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        icon.setAttribute("viewBox", "0 0 24 24");
        icon.setAttribute("width", "22");
        icon.setAttribute("height", "22");
        icon.innerHTML = '<path d="M21 16v-2l-8-5V3.5A1.5 1.5 0 0 0 11.5 2 1.5 1.5 0 0 0 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z" fill="#c9f7ff"/>';
        const label = document.createElement("span");
        label.textContent = String(feature.properties?.name ?? "");
        element.append(icon, label);
        // The airport coordinate must sit at the aircraft icon's center, not
        // at the center of the combined icon + label block. Otherwise route
        // caps converge below the icon and form a stray star-shaped "point".
        markers.push(new maplibregl.Marker({ element, anchor: "top", offset: [0, -11] })
          .setLngLat([longitude, latitude]).addTo(map));
      }
    };
    map.on("moveend", update);
    registry.register({
      id: "map/airports", group: "airports",
      setVisible: value => { visible = value; update(); },
      dispose: () => {
        map.off("moveend", update);
        markers.forEach(marker => marker.remove());
        markers = [];
      },
    });
    return () => registry.destroy();
  }, [mapLanguage, nativeBasemap, status, scene]);

  useEffect(()=>{buildingCacheLimitRef.current=buildingCacheLimitMB;buildingOverlayRef.current?.updateMemoryLimit(buildingCacheLimitMB);},[buildingCacheLimitMB]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== "ready") return;
    let failed = false;
    const update = () => {
      if (!scene.current.visibility.transit) { setTransitStatus(""); return; }
      if (nativeBasemap && !apiKey) { setTransitStatus("配置地图服务后可显示轨道交通"); return; }
      if (map.getZoom() < TRANSIT_MIN_ZOOM) { setTransitStatus("轨道交通 · 继续放大显示线路"); return; }
      if (nativeBasemap) { setTransitStatus(""); return; }
      if (failed) { setTransitStatus("轨道交通数据加载失败"); return; }
      const sources = TRANSIT_NETWORKS.map(network => `urban-transit-${network}`);
      if (map.getSource("urban-transit-current")) sources.push("urban-transit-current");
      if (!sources.every(source => map.getSource(source) && map.isSourceLoaded(source))) {
        setTransitStatus("正在加载轨道交通…");
        return;
      }
      const lines = (map.getStyle().layers ?? []).filter(layer => layer.id.startsWith("urban-transit-") && layer.type === "line" && !layer.id.endsWith("-feed"));
      const visible = map.queryRenderedFeatures({layers: lines.map(layer => layer.id)}).length > 0;
      setTransitStatus(visible ? "" : sources.some(source => map.querySourceFeatures(source, {sourceLayer: "lines"}).length > 0)
        ? "轨道交通 · 继续放大显示线路" : "当前视野暂无轨道交通数据");
    };
    const onError = (event: maplibregl.ErrorEvent) => {
      if ("sourceId" in event && String(event.sourceId).startsWith("urban-transit-")) {
        failed = true;
        update();
      }
    };
    const onMove = () => { failed = false; update(); };
    let enabled = scene.current.visibility.transit;
    const unsubscribe = scene.subscribe(snapshot => {
      if (enabled === snapshot.visibility.transit) return;
      enabled = snapshot.visibility.transit;
      update();
    });
    map.on("idle", update);
    map.on("moveend", onMove);
    map.on("error", onError);
    update();
    return () => {
      unsubscribe();
      map.off("idle", update);
      map.off("moveend", onMove);
      map.off("error", onError);
    };
  }, [apiKey, nativeBasemap, scene, status]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== "ready") return;
    const applyVisibility = (group: keyof typeof scene.current.visibility) => {
      const visibility = scene.current.visibility;
      const nativeFootprint = scene.current.nativeMapFeatures && Boolean(nativeFootprintGeometry(scene.current.footprint));
      applyMapLayerVisibility(map, visibility, {
        density: Boolean(footprintDensityRef.current || scene.visuals.current.footprint || nativeFootprint),
        line: footprintLodRef.current === "line",
        photosInEngine: scene.visuals.current.photos || scene.current.nativeMapFeatures,
      }, group);
      if (group === "trajectory") footprintDensityRef.current?.setVisible(visibility.trajectory && !scene.visuals.current.footprint && !nativeFootprint);
    };
    const disposeStyles = registerStyleRenderChannels(scene, map, "map/style", applyVisibility);
    const disposeVisuals = scene.visuals.subscribe(() => applyVisibility("trajectory"));
    let nativeFeatures = scene.current.nativeMapFeatures;
    let nativeFootprint = nativeFootprintGeometry(scene.current.footprint);
    const disposeNative = scene.subscribe(snapshot => {
      const coordinates = nativeFootprintGeometry(snapshot.footprint);
      if (nativeFeatures === snapshot.nativeMapFeatures && nativeFootprint === coordinates) return;
      nativeFeatures = snapshot.nativeMapFeatures;
      nativeFootprint = coordinates;
      if (mapRef.current === map) applyVisibility("trajectory");
    });
    return () => { disposeNative(); disposeVisuals(); disposeStyles(); };
  }, [scene, status]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || status !== "ready") return;
    let timer = 0;
    let controller: AbortController | null = null;
    let latest: [number, number] | null = null;
    const sample = () => {
      if (!latest) return;
      controller?.abort();
      const requestController = new AbortController();
      controller = requestController;
      const coordinate = latest;
      sampleTerrainProfile([coordinate], apiKey, requestController.signal).then(points => {
        if (!requestController.signal.aborted && points[0]) onPointerLocation(points[0]);
      }).catch(() => undefined);
    };
    const move = (event: maplibregl.MapMouseEvent) => {
      latest = [event.lngLat.lng, event.lngLat.lat];
      onPointerLocation([latest[0], latest[1], Number.NaN]);
      window.clearTimeout(timer);
      if (apiKey) timer = window.setTimeout(sample, 180);
    };
    map.on("mousemove", move);
    return () => {
      map.off("mousemove", move);
      window.clearTimeout(timer);
      controller?.abort();
    };
  }, [apiKey, onPointerLocation, status]);

  useEffect(()=>{
    const map=mapRef.current;
    if(!map || status!=="ready")return;
    let routeOpacity: "hidden" | "visible" | undefined;
    const applyRenderer = () => {
      if (mapRef.current !== map) return;
      const opacity = nativeBasemap || scene.visuals.current.annotations ? 0 : 1;
      const routes = opacity === 0 ? "hidden" : "visible";
      if (routes !== routeOpacity && map.getLayer("annotation-routes")) {
        routeOpacity = routes;
        map.setPaintProperty("annotation-routes", "line-opacity", opacity);
      }
      for (const [id, property] of [["annotation-points", "circle-opacity"], ["annotation-points", "circle-stroke-opacity"]] as const) {
        if (map.getLayer(id) && map.getPaintProperty(id, property) !== opacity) map.setPaintProperty(id, property, opacity);
      }
    };
    const update = (snapshot: typeof scene.current) => {
      if (mapRef.current !== map) return;
      const features = legacyMapAnnotationGeometry(snapshot.annotationGeometry);
    const source=map.getSource("annotations") as maplibregl.GeoJSONSource|undefined;
    if(source)source.setData(features);
    else {
      map.addSource("annotations",{type:"geojson",data:features});
      map.addLayer({id:"annotation-routes",type:"line",source:"annotations",filter:["==",["geometry-type"],"LineString"],layout:{"line-cap":"round","line-join":"round"},paint:{"line-color":["get","color"],"line-width":["case",["==",["get","selected"],true],3,2],"line-opacity":1}});
      map.addLayer({id:"annotation-points",type:"circle",source:"annotations",filter:["==",["geometry-type"],"Point"],paint:{"circle-color":["get","color"],"circle-radius":["case",["==",["get","selected"],true],4,2.5],"circle-stroke-width":0.75,"circle-stroke-color":"#fff","circle-opacity":1}});
    }
    applyRenderer();
    };
    let previous = scene.current.annotationGeometry;
    let previousNativeRoutes = scene.current.nativeMapFeatures;
    update(scene.current);
    const unsubscribe = scene.subscribe(snapshot => {
      const routesChanged = snapshot.nativeMapFeatures !== previousNativeRoutes;
      previousNativeRoutes = snapshot.nativeMapFeatures;
      if (snapshot.annotationGeometry === previous) {
        if (routesChanged) applyRenderer();
        return;
      }
      previous = snapshot.annotationGeometry;
      update(snapshot);
    });
    const unsubscribeVisual = scene.visuals.subscribe(applyRenderer);
    map.on("styledata", applyRenderer);
    return () => { unsubscribe(); unsubscribeVisual(); map.off("styledata", applyRenderer); };
  },[scene,status,nativeBasemap]);

  useEffect(()=>{
    const map=mapRef.current;
    if(!map || status!=="ready" || !annotationFocus)return;
    const selected=annotations.nodes.find(n=>n.id===annotationFocus.id);
    if(!selected)return;
    const descendants=new Set([selected.id]);
    if(selected.kind==="folder") {let changed=true;while(changed){changed=false;for(const n of annotations.nodes)if(n.parentId&&descendants.has(n.parentId)&&!descendants.has(n.id)){descendants.add(n.id);changed=true;}}}
    const bounds=new maplibregl.LngLatBounds();
    for(const n of annotations.nodes)if(descendants.has(n.id))for(const c of n.coordinates)bounds.extend([c[0],c[1]]);
    if(!bounds.isEmpty())map.fitBounds(bounds,{padding:{top:120,bottom:180,left:350,right:32},maxZoom:14,duration:700});
  },[annotationFocus,status]);

  useEffect(()=>{
    const map=mapRef.current;
    if(!map || status!=="ready")return;
    map.getCanvas().style.cursor=astronomyActive || drawMode!=="select"?"crosshair":"";
    const click=(e:maplibregl.MapMouseEvent)=>{
      if (astronomyActive) {
        const { lng, lat } = e.lngLat.wrap();
        onObservationSelect([lng, lat]);
        return;
      }
      if(drawMode!=="select"){onDrawCoordinate([((e.lngLat.lng+180)%360+360)%360-180,e.lngLat.lat]);return;}
      onAnnotationSelect(pickMapAnnotationId(map, e.point, scene));
    };
    const doubleClick=(e:maplibregl.MapMouseEvent)=>{
      if(astronomyActive || drawMode!=="select" || !scene.current.visibility.annotations)return;
      const id = pickMapAnnotationId(map, e.point, scene, true);
      if (id) onAnnotationFocus(id);
    };
    const key=(e:KeyboardEvent)=>{
      if(astronomyActive || isEditableTarget(e.target))return;
      if(e.key==="Escape")onCancelDrawing();
      if(e.key==="Enter"&&drawMode==="route"){e.preventDefault();onFinishRoute();}
    };
    map.on("click",click);map.on("dblclick",doubleClick);window.addEventListener("keydown",key);
    return()=>{map.off("click",click);map.off("dblclick",doubleClick);window.removeEventListener("keydown",key);};
  },[astronomyActive,onObservationSelect,drawMode,status,onDrawCoordinate,onAnnotationSelect,onAnnotationFocus,onFinishRoute,onCancelDrawing,scene]);

  useEffect(() => {
    const map = mapRef.current;
    const node = visibleAnnotations(annotations).find(candidate => candidate.id === annotationSelectedId);
    if (!map || status !== "ready" || astronomyActive || drawMode !== "select" || !node || node.coordinates.length > 200) return;
    const registry = new RenderChannelRegistry(scene);
    const positions: [number, number][] = node.coordinates.map(([longitude, latitude]) => [longitude, latitude]);
    const markers = positions.map((position, index) => {
      const element = document.createElement("div");
      element.className = "annotation-handle";
      element.title = "拖动调整坐标";
      const marker = new maplibregl.Marker({element, draggable: true}).setLngLat(position).addTo(map);
      const updatePosition = () => {
        const {lng, lat} = marker.getLngLat();
        const coordinate: [number, number] = [((lng + 180) % 360 + 360) % 360 - 180, lat];
        positions[index] = coordinate;
        scene.setAnnotationHandles(positions.slice());
        return coordinate;
      };
      marker.on("drag", updatePosition);
      marker.on("dragend", () => onMoveAnnotationCoordinate(node.id, index, updatePosition()));
      return marker;
    });
    scene.setAnnotationHandles(positions.slice());
    const applyRenderer = () => {
      const opacity = scene.visuals.current.handles ? "0" : "";
      for (const marker of markers) marker.getElement().style.opacity = opacity;
    };
    applyRenderer();
    const unsubscribeVisuals = scene.visuals.subscribe(applyRenderer);
    registry.register({
      id: "map/annotation-handles", group: "annotations",
      setVisible: visible => markers.forEach(marker => {
        marker.getElement().style.display = visible ? "" : "none";
      }),
      dispose: () => markers.forEach(marker => marker.remove()),
    });
    return () => {
      unsubscribeVisuals();
      registry.destroy();
      scene.setAnnotationHandles([]);
    };
  }, [annotations, annotationSelectedId, astronomyActive, drawMode, status, onMoveAnnotationCoordinate, scene]);

  useEffect(() => {
    const map = mapRef.current;

    if (!map || status !== "ready") return;
    if (!pointDataset) {
      const photoSource = map.getSource<maplibregl.GeoJSONSource>(PHOTO_SOURCE_ID);
      photoSource?.setData(toMultiPoint([]));
      footprintDensityRef.current?.setCoordinates([]);
      footprintDensityRef.current?.setLinePaths([]);
      map.getSource<maplibregl.GeoJSONSource>(FOOTPRINT_SOURCE_ID)?.setData(toMultiPoint([]));
      map.getSource<maplibregl.GeoJSONSource>(FALLBACK_ROUTE_SOURCE_ID)?.setData({
        type: "Feature", properties: {}, geometry: {type: "MultiLineString", coordinates: []},
      });
      setFootprint(null);
      return;
    }

    const routePaths = toFootprintRoutePaths(
      renderedFootprint.coordinates,
      renderedFootprint.timestamps,
    );
    let footprintGeoJson: ReturnType<typeof toMultiPoint> | undefined;
    const ensureLegacyFootprintLayers = () => {
      if (footprintGeoJson) return;
      footprintGeoJson = toMultiPoint(renderedFootprint.coordinates);
      // Photos are sparse, independent observations: always keep the complete
      // point set instead of applying the trajectory's continuity-based LOD.
      const photoGeoJson = toMultiPoint(pointDataset.photoCoordinates);
      const footprintSource = map.getSource(FOOTPRINT_SOURCE_ID);
      const photoSource = map.getSource(PHOTO_SOURCE_ID);

      if (footprintSource) {
        (footprintSource as maplibregl.GeoJSONSource).setData(footprintGeoJson);
      } else {
        map.addSource(FOOTPRINT_SOURCE_ID, {
          type: "geojson",
          data: footprintGeoJson,
        });
        map.addLayer({
          id: FOOTPRINT_LAYER_ID,
          type: "circle",
          source: FOOTPRINT_SOURCE_ID,
          paint: {
            "circle-color": "#b9f5c5",
            "circle-opacity": 0.12,
            "circle-radius": [
              "interpolate",
              ["linear"],
              ["zoom"],
              1,
              0.6,
              8,
              1.1,
              14,
              2,
            ],
            "circle-blur": 0.15,
          },
        });
      }

      if (photoSource) {
        (photoSource as maplibregl.GeoJSONSource).setData(photoGeoJson);
      } else {
        map.addSource(PHOTO_SOURCE_ID, {
          type: "geojson",
          data: photoGeoJson,
        });
        map.addLayer({
          id: PHOTO_LAYER_ID,
          type: "circle",
          source: PHOTO_SOURCE_ID,
          paint: {
            "circle-color": "#ffe36e",
            "circle-opacity": 0.82,
            "circle-radius": [
              "interpolate",
              ["linear"],
              ["zoom"],
              ...photoPointRadiusStops,
            ],
            "circle-blur": 0.15,
          },
        });
      }

      const density = footprintDensityRef.current;
      if (density) {
        density.setCoordinates(renderedFootprint.coordinates);
        density.setLinePaths(routePaths);
      } else {
        const layer = new FootprintDensity(renderedFootprint.coordinates, routePaths);
        try {
          map.addLayer(layer, PHOTO_LAYER_ID);
          footprintDensityRef.current = layer;
          map.setLayoutProperty(FOOTPRINT_LAYER_ID, "visibility", "none");
        } catch (error) {
          console.warn("浮点轨迹密度不可用，使用普通轨迹点与路线", error);
          if (map.getLayer(layer.id)) map.removeLayer(layer.id);
          else layer.onRemove();
          const fallbackSource = map.getSource(FALLBACK_ROUTE_SOURCE_ID);
          if (fallbackSource) {
            (fallbackSource as maplibregl.GeoJSONSource).setData({
              type: "Feature",
              properties: {},
              geometry: {type: "MultiLineString", coordinates: routePaths},
            });
          } else {
            map.addSource(FALLBACK_ROUTE_SOURCE_ID, {
              type: "geojson",
              data: {
                type: "Feature",
                properties: {},
                geometry: {type: "MultiLineString", coordinates: routePaths},
              },
            });
            map.addLayer({
              id: FALLBACK_ROUTE_LAYER_ID,
              type: "line",
              source: FALLBACK_ROUTE_SOURCE_ID,
              layout: {
                visibility: "none",
                "line-cap": "round",
                "line-join": "round",
              },
              paint: {
                "line-color": "#b9f5c5",
                "line-opacity": 0.72,
                "line-width": ["interpolate", ["linear"], ["zoom"], 1, 0.7, 8, 1.4, 14, 2.4],
                "line-blur": 0.2,
              },
            });
          }
        }
      }
    };

    let appliedLod: FootprintLod | null = null;
    const applyFootprintLod = (lod: FootprintLod, coordinates?: Float64Array) => {
      if (lod === appliedLod && !coordinates && !(lod === "line" && nativeBasemap)) return;
      const previousLod = appliedLod;
      appliedLod = lod;
      footprintLodRef.current = lod;
      const mode = lod === "line" ? "line" : "points";
      const displayCoordinates = coordinates ?? renderedFootprint.coordinates;
      const coarse = lod === "coarse";
      const bounds = mode === "line" && nativeBasemap ? map.getBounds() : null;
      const nativePaths = bounds ? footprintPathsInView(routePaths, bounds.getWest(), bounds.getEast(), bounds.getSouth(), bounds.getNorth()) : undefined;
      const nextFootprint = {mode, coarse, coordinates: displayCoordinates, paths: routePaths, nativePaths} as const;
      setFootprint(previous => previous?.mode === mode && previous.coarse === coarse && previous.coordinates === displayCoordinates && previous.paths === routePaths
        && previous.nativePaths === nativePaths ? previous : nextFootprint);

      const nativeGeometry = nativeBasemap && nativeFootprintGeometry(nextFootprint);
      if (!nativeGeometry) ensureLegacyFootprintLayers();
      const legacyDensity = footprintDensityRef.current;
      if (legacyDensity) {
        if (!nativeGeometry) {
          legacyDensity.setMode(mode);
          legacyDensity.setCoordinates(displayCoordinates);
        }
        legacyDensity.setVisible(scene.current.visibility.trajectory && !scene.visuals.current.footprint && !nativeGeometry);
      } else if (!nativeGeometry && footprintGeoJson && (coordinates || previousLod !== lod)) {
        map.getSource<maplibregl.GeoJSONSource>(FOOTPRINT_SOURCE_ID)?.setData(coordinates ? toMultiPoint(coordinates) : footprintGeoJson);
      }
      applyMapLayerVisibility(map, scene.current.visibility, {
        density: Boolean(legacyDensity || scene.visuals.current.footprint),
        line: mode === "line",
        photosInEngine: scene.visuals.current.photos || scene.current.nativeMapFeatures || nativeBasemap,
      }, "trajectory");
    };

    const desktop = window.replaymod;
    const sessionId = ++nextFootprintSessionId;
    let started = false;
    const queue = desktop?.evaluateFootprintLod && new FootprintLodQueue(async view => {
      if (pointDataset.nativeDatasetId !== undefined) {
        return desktop.queryDatasetFootprint(pointDataset.nativeDatasetId, view,
          flightRouteSegments.map(segment => [segment.startTime, segment.endTime]));
      }
      if (started) return desktop.evaluateFootprintLod(sessionId, view);
      started = true;
      const count = Math.min(renderedFootprint.timestamps.length, Math.floor(renderedFootprint.coordinates.length / 2));
      const column = (values: ArrayLike<number>, length: number) =>
        (values instanceof Float64Array ? values : Float64Array.from(values)).subarray(0, length);
      return desktop.evaluateFootprintLod(sessionId, view, {
        coordinates: column(renderedFootprint.coordinates, count * 2),
        timestamps: column(renderedFootprint.timestamps, count),
      });
    }, ({lod, coordinates}) => applyFootprintLod(lod, coordinates), error => {
      desktop.closeFootprintLod(sessionId);
      console.warn("原生足迹 LOD 更新失败", error);
    });
    const evaluateFootprintLod = () => {
      if (!queue || map.isMoving() || !scene.current.visibility.trajectory) return;
      const zoom = map.getZoom();
      const bounds = map.getBounds();
      queue.request({
        previous: footprintLodRef.current,
        zoom,
        latitude: map.getCenter().lat,
        diameter: 2 * footprintRadius(zoom),
        west: bounds.getWest(),
        east: bounds.getEast(),
        south: bounds.getSouth(),
        north: bounds.getNorth(),
      });
    };
    const invalidateLod = () => { queue?.invalidate(); };
    applyFootprintLod("points");
    map.on("movestart", invalidateLod);
    map.on("moveend", evaluateFootprintLod);
    const lodChannels = new RenderChannelRegistry(scene);
    lodChannels.register({
      id: "map/footprint-lod",
      group: "trajectory",
      setVisible: visible => { if (visible) evaluateFootprintLod(); else invalidateLod(); },
      dispose: () => {
        map.off("movestart", invalidateLod);
        map.off("moveend", evaluateFootprintLod);
        queue?.dispose();
        if (started) desktop?.closeFootprintLod(sessionId);
      },
    });

    if (restoreCameraRef.current) {
      restoreCameraRef.current = false;
      return () => {
        lodChannels.destroy();
      };
    }
    map.fitBounds(
      [
        [pointDataset.bounds[0], pointDataset.bounds[1]],
        [pointDataset.bounds[2], pointDataset.bounds[3]],
      ],
      {
        padding: {
          top: 84,
          right: 32,
          bottom: 150,
          left: 320,
        },
        duration: 900,
        maxZoom: 13,
      },
    );
    return () => {
      lodChannels.destroy();
    };
  }, [pointDataset, renderedFootprint, status, scene, nativeBasemap]);

  useEffect(() => {
    const mapReady = mapRef.current;
    if (!mapReady || status !== "ready" || !flightRoutes.length) return;
    const map = mapReady;
    const mapContainer = map.getContainer();
    const routeOverlay = document.createElement("canvas");
    Object.assign(routeOverlay.style, {
      position: "absolute", inset: "0", width: "100%", height: "100%",
      pointerEvents: "none", overflow: "hidden", zIndex: "100",
    });
    const routeContext = nativeBasemap ? null : routeOverlay.getContext("2d");
    if (!nativeBasemap && !routeContext) return;
    // MapLibre 的内层 canvas 容器没有可用高度。
    if (routeContext) mapContainer.append(routeOverlay);
    let routesVisible = scene.current.visibility.airports;
    // 分段线性插值（zoom→值），与原 MapLibre circle 层 interpolate 口径一致。
    const piecewise = (zoom: number, stops: ReadonlyArray<readonly [number, number]>) => {
      if (zoom <= stops[0][0]) return stops[0][1];
      for (let i = 1; i < stops.length; i += 1) {
        if (zoom <= stops[i][0]) {
          const [z0, v0] = stops[i - 1];
          const [z1, v1] = stops[i];
          return v0 + (v1 - v0) * (zoom - z0) / (z1 - z0);
        }
      }
      return stops.at(-1)![1];
    };
    let lastNativeFrame = "";
    const publishFlights = (data: FeatureCollection<Geometry>) => {
      const canvas = nativeCanvas.current;
      if (!nativeBasemap || canvas?.dataset.nativeFrame !== "ready") return;
      const frame = canvas.id + JSON.stringify(data.features);
      if (frame === lastNativeFrame) return;
      lastNativeFrame = frame;
      window.replaymod?.updateNativeMapOverlay(canvas.id, "flights", data);
    };
    const drawRoutes = () => {
      const features: FeatureCollection<Geometry> = {type: "FeatureCollection", features: []};
      routeOverlay.style.display = routesVisible ? "block" : "none";
      if (!routesVisible) { publishFlights(features); return; }
      const container = map.getContainer();
      const pixelRatio = window.devicePixelRatio || 1;
      const widthPx = Math.round(container.clientWidth * pixelRatio);
      const heightPx = Math.round(container.clientHeight * pixelRatio);
      if (routeOverlay.width !== widthPx) routeOverlay.width = widthPx;
      if (routeOverlay.height !== heightPx) routeOverlay.height = heightPx;
      if (routeContext) {
        routeContext.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
        routeContext.clearRect(0, 0, container.clientWidth, container.clientHeight);
      }
      const zoom = map.getZoom();
      // 全国视角保持纤细（0.625px），放大到省级以下后逐步加粗，近地视角约 2.4px。
      const width = piecewise(zoom, [[1, .625], [5, .625], [14, 2.4]]);
      // 高饱和亮青、不透明：浅色低饱和青叠在灰度地形上会发“污”。
      if (routeContext) {
        routeContext.strokeStyle = "#22ebff";
        routeContext.lineWidth = width;
        routeContext.lineCap = "round";
        routeContext.lineJoin = "round";
      }
      const unproject = ({x, y}: {x: number; y: number}) => map.unproject([x, y]).toArray();
      // 箭头尺寸：全国视角 9px，随放大增长到约 13px。
      const arrowLength = piecewise(zoom, [[1, 9], [5, 9], [14, 13]]);
      // 放大后为机场图标和标签留空，避免多条航线的圆角端点叠成亮点。
      const endpointGap = zoom >= AIRPORT_MIN_ZOOM ? 24 : 0;
      // canvas 铺满整个应用，实际可见地图区由中央交互区决定。
      const containerRect = container.getBoundingClientRect();
      const interactionRect = document.querySelector<HTMLElement>(".map-interaction-area")?.getBoundingClientRect();
      const viewLeft = interactionRect ? interactionRect.left - containerRect.left : 0;
      const viewTop = interactionRect ? interactionRect.top - containerRect.top : 0;
      const viewRight = interactionRect ? interactionRect.right - containerRect.left : container.clientWidth;
      const viewBottom = interactionRect ? interactionRect.bottom - containerRect.top : container.clientHeight;
      const viewMargin = arrowLength * .9 + 6;
      const minX = viewLeft + viewMargin;
      const maxX = viewRight - viewMargin - 52;
      const minY = viewTop + viewMargin;
      const maxY = viewBottom - viewMargin;
      const insideView = (p: {x: number; y: number}) =>
        p.x >= viewLeft && p.x <= viewRight && p.y >= viewTop && p.y <= viewBottom;
      const insideSafe = (p: {x: number; y: number}) =>
        p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
      const trimPolyline = (pts: Array<{x: number; y: number}>, gap: number) => {
        if (gap <= 0 || pts.length < 2) return pts;
        const lengths = [0];
        for (let i = 1; i < pts.length; i += 1) {
          lengths[i] = lengths[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        }
        const total = lengths.at(-1)!;
        if (!(total > gap * 2)) return [];
        const at = (distance: number) => {
          if (distance <= 0) return pts[0];
          if (distance >= total) return pts.at(-1)!;
          let i = 1;
          while (lengths[i] < distance) i += 1;
          const segment = lengths[i] - lengths[i - 1] || 1;
          const t = (distance - lengths[i - 1]) / segment;
          return {x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * t, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * t};
        };
        const trimmed = [at(gap)];
        for (let i = 1; i < pts.length - 1; i += 1) {
          if (lengths[i] > gap && lengths[i] < total - gap) trimmed.push(pts[i]);
        }
        trimmed.push(at(total - gap));
        return trimmed;
      };
      const airportCoordinateKey = ([longitude, latitude]: readonly [number, number]) =>
        `${longitude.toFixed(4)},${latitude.toFixed(4)}`;
      const project = ([longitude, latitude]: readonly [number, number]) => map.project([longitude, latitude]);
      const visibleAirportTraffic = new Map<string, number>();
      for (const route of flightRoutes) {
        // 起降端都不在当前真实可见地图区时视为过境航线：整条不画。
        if (!route.length) continue;
        const start = project(route[0]);
        const end = project(route.at(-1)!);
        if (!insideView(start) && !insideView(end)) continue;
        // 完整弧用于箭头切向；实际描边用两端缩短后的路径。
        const points = route.map((coordinate, index) =>
          index === 0 ? start : index === route.length - 1 ? end : project(coordinate));
        for (const endpoint of [route[0], route.at(-1)!]) {
          const key = airportCoordinateKey(endpoint);
          visibleAirportTraffic.set(key, (visibleAirportTraffic.get(key) ?? 0) + 1);
        }
        const pathPoints = trimPolyline(points, endpointGap);
        if (pathPoints.length > 1) {
          if (routeContext) {
            routeContext.beginPath();
            pathPoints.forEach((point, index) => index
              ? routeContext.lineTo(point.x, point.y)
              : routeContext.moveTo(point.x, point.y));
            routeContext.stroke();
          } else {
            const coordinates = endpointGap ? pathPoints.map(unproject) : route.map(point => [...point]);
            features.features.push({type: "Feature", properties: {}, geometry: {type: "LineString", coordinates}});
          }
        }

        // 裁切整段折线以定位箭头。高倍缩放时，相邻采样点之间也可能跨过安全边框。
        const clipToSafeRect = (start: {x: number; y: number}, end: {x: number; y: number}) => {
          const dx = end.x - start.x;
          const dy = end.y - start.y;
          const p = [-dx, dx, -dy, dy];
          const q = [start.x - minX, maxX - start.x, start.y - minY, maxY - start.y];
          let from = 0;
          let to = 1;
          for (let i = 0; i < 4; i += 1) {
            if (Math.abs(p[i]) < 1e-9) {
              if (q[i] < 0) return null;
              continue;
            }
            const ratio = q[i] / p[i];
            if (p[i] < 0) from = Math.max(from, ratio);
            else to = Math.min(to, ratio);
            if (from > to) return null;
          }
          const at = (ratio: number) => ({x: start.x + dx * ratio, y: start.y + dy * ratio});
          return {start: at(from), end: at(to)};
        };
        let center: {x: number; y: number} | null = null;
        let tangentStart: {x: number; y: number} | null = null;
        let tangentEnd: {x: number; y: number} | null = null;
        // 原曲线弧长中点（不使用为机场图标留白后的截短线）。
        const segmentLengths: number[] = [];
        let pathLength = 0;
        for (let i = 1; i < points.length; i += 1) {
          const length = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
          segmentLengths.push(length);
          pathLength += length;
        }
        let traversed = 0;
        const midpointDistance = pathLength / 2;
        let curveMidpoint: {x: number; y: number} | null = null;
        let midpointTangentStart: {x: number; y: number} | null = null;
        let midpointTangentEnd: {x: number; y: number} | null = null;
        for (let i = 1; i < points.length; i += 1) {
          const length = segmentLengths[i - 1];
          if (traversed + length >= midpointDistance && length > 1e-6) {
            const ratio = (midpointDistance - traversed) / length;
            const start = points[i - 1];
            const end = points[i];
            curveMidpoint = {x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio};
            midpointTangentStart = start;
            midpointTangentEnd = end;
            break;
          }
          traversed += length;
        }
        // 原中点可见时用中点；仅在中点不可见时才吸附到可见边缘。
        if (curveMidpoint && midpointTangentStart && midpointTangentEnd
          && insideSafe(curveMidpoint)
          && insideView(curveMidpoint)) {
          center = curveMidpoint;
          tangentStart = midpointTangentStart;
          tangentEnd = midpointTangentEnd;
        }
        if (!center) {
          let edgeDepth = Number.POSITIVE_INFINITY;
          for (let i = 1; i < pathPoints.length; i += 1) {
            const segmentStart = pathPoints[i - 1];
            const segmentEnd = pathPoints[i];
            const clipped = clipToSafeRect(segmentStart, segmentEnd);
            if (!clipped) continue;
            // 相同深度时取航线方向上更靠后的交点，使穿屏航线的箭头落在去向一侧。
            for (const point of [clipped.start, clipped.end]) {
              const depth = Math.min(point.x - minX, maxX - point.x, point.y - minY, maxY - point.y);
              if (depth <= edgeDepth) {
                edgeDepth = depth;
                center = point;
                tangentStart = segmentStart;
                tangentEnd = segmentEnd;
              }
            }
          }
        }
        if (!center || !tangentStart || !tangentEnd) continue;
        let tangentX = tangentEnd.x - tangentStart.x;
        let tangentY = tangentEnd.y - tangentStart.y;
        const tangentLength = Math.hypot(tangentX, tangentY);
        if (!(tangentLength > 1e-6)) continue;
        tangentX /= tangentLength;
        tangentY /= tangentLength;
        const perpendicularX = -tangentY;
        const perpendicularY = tangentX;
        const halfLength = arrowLength / 2;
        const halfWidth = arrowLength * .42;
        // 尾缘凹点在中心后方、但比两翼更靠前，构成向内凹进的燕尾缺口。
        const notchBack = halfLength * .35;
        const tipX = center.x + tangentX * halfLength;
        const tipY = center.y + tangentY * halfLength;
        const wingRightX = center.x - tangentX * halfLength + perpendicularX * halfWidth;
        const wingRightY = center.y - tangentY * halfLength + perpendicularY * halfWidth;
        const notchX = center.x - tangentX * notchBack;
        const notchY = center.y - tangentY * notchBack;
        const wingLeftX = center.x - tangentX * halfLength - perpendicularX * halfWidth;
        const wingLeftY = center.y - tangentY * halfLength - perpendicularY * halfWidth;
        if (!routeContext) {
          const ring = [[tipX, tipY], [wingRightX, wingRightY], [notchX, notchY], [wingLeftX, wingLeftY], [tipX, tipY]]
            .map(([x, y]) => unproject({x, y}));
          features.features.push({type: "Feature", properties: {}, geometry: {type: "Polygon", coordinates: [ring]}});
          continue;
        }
        routeContext.beginPath();
        routeContext.moveTo(tipX, tipY);
        routeContext.lineTo(wingRightX, wingRightY);
        routeContext.lineTo(notchX, notchY);
        routeContext.lineTo(wingLeftX, wingLeftY);
        routeContext.closePath();
        routeContext.fillStyle = "#a8f7ff";
        routeContext.fill();
      }

      // 按可见航线数增强机场光晕，放大到图标出现时隐藏光晕。
      if (zoom < AIRPORT_MIN_ZOOM) {
        routeContext?.save();
        if (routeContext) routeContext.globalCompositeOperation = "lighter";
        const drawEndpoint = (longitude: number, latitude: number, traffic: number) => {
          const {x, y} = map.project([longitude, latitude]);
          const trafficScale = Math.sqrt(Math.max(1, traffic));
          const bloom = piecewise(zoom, [[1, 1.8], [8, 3.2], [9.9, 4.5]]) + (trafficScale - 1) * 1.15;
          const bloomAlpha = Math.min(.2 + Math.log2(Math.max(1, traffic) + 1) * .045, .42);
          const core = piecewise(zoom, [[1, .7], [8, 1.05], [9.9, 1.4]])
            + Math.min(Math.log2(Math.max(1, traffic) + 1) * .12, .55);
          if (!routeContext) {
            features.features.push({type: "Feature", properties: {bloom: bloom * 1.9, core, opacity: bloomAlpha},
              geometry: {type: "Point", coordinates: [longitude, latitude]}});
            return;
          }
          const bloomGradient = routeContext.createRadialGradient(x, y, 0, x, y, bloom * 1.9);
          bloomGradient.addColorStop(0, `rgba(168,247,255,${bloomAlpha})`);
          bloomGradient.addColorStop(.28, `rgba(34,235,255,${bloomAlpha * .72})`);
          bloomGradient.addColorStop(1, "rgba(189,245,255,0)");
          routeContext.fillStyle = bloomGradient;
          routeContext.beginPath();
          routeContext.arc(x, y, bloom * 1.85, 0, Math.PI * 2);
          routeContext.fill();
          const coreGradient = routeContext.createRadialGradient(x, y, 0, x, y, core * 1.15);
          coreGradient.addColorStop(0, "rgba(226,252,255,.94)");
          coreGradient.addColorStop(.72, "rgba(168,247,255,.78)");
          coreGradient.addColorStop(1, "rgba(189,245,255,0)");
          routeContext.fillStyle = coreGradient;
          routeContext.beginPath();
          routeContext.arc(x, y, core * 1.15, 0, Math.PI * 2);
          routeContext.fill();
        };
        for (const [longitude, latitude] of flightAirports) {
          const traffic = visibleAirportTraffic.get(airportCoordinateKey([longitude, latitude])) ?? 0;
          if (traffic > 0) drawEndpoint(longitude, latitude, traffic);
        }
        routeContext?.restore();
      }
      publishFlights(features);
    };
    const drawRoutesGuarded = () => {
      try {
        drawRoutes();
      } catch (error) {
        // 覆盖层绘制不能打断 MapLibre 的 render 事件循环。
        console.error("[flight-routes] overlay draw failed", error);
      }
    };
    map.on("render", drawRoutesGuarded);
    const flightCanvas = nativeCanvas.current;
    flightCanvas?.addEventListener("native-map-frame", drawRoutesGuarded);
    const registry = new RenderChannelRegistry(scene);
    registry.register({
      id: "map/airport-flight-routes",
      group: "airports",
      setVisible: visible => {
        routesVisible = visible;
        drawRoutesGuarded();
      },
      dispose: () => {
        map.off("render", drawRoutesGuarded);
        flightCanvas?.removeEventListener("native-map-frame", drawRoutesGuarded);
        publishFlights({type: "FeatureCollection", features: []});
        routeOverlay.remove();
      },
    });
    return () => registry.destroy();
  }, [flightRoutes, flightAirports, scene, status, nativeBasemap]);

  useEffect(() => {
    const map = mapRef.current;

    if (!map || status !== "ready" || !pointDataset || astronomyActive) {
      return;
    }

    const handleClick = (event: maplibregl.MapMouseEvent) => {
      if(drawMode!=="select" || !scene.current.visibility.trajectory)return;
      if (pickMapAnnotationId(map, event.point, scene)) return;
      const bounds = map.getCanvas().getBoundingClientRect();
      const picked = scene.picking.pick({viewId: "map", target: "trajectory", x: bounds.left + event.point.x, y: bounds.top + event.point.y, radius: POINT_HIT_RADIUS});
      // Preserve the verified fallback until real-GPU parity is established.
      const timestamp = picked?.timestamp ?? findNearestMapPoint(map, event.point, pointDataset)?.timestamp ?? null;

      if (timestamp !== null) {
        onPointSelect(timestamp);
      }
    };

    let hoverFrame: number | null = null;
    let hoverPoint: {x: number; y: number} | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const clearHover = () => {
      hoverPoint = null;
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
      if (hoverFrame !== null) cancelAnimationFrame(hoverFrame);
      hoverFrame = null;
      if (scene.current.cursor?.source === "map") scene.setCursor(null);
    };
    const handleHover = (event: maplibregl.MapMouseEvent) => {
      if (drawMode !== "select" || !scene.current.visibility.trajectory || map.isMoving()) { clearHover(); return; }
      hoverPoint = event.point;
      if (hoverFrame !== null) return;
      hoverFrame = requestAnimationFrame(() => {
        hoverFrame = null;
        if (!hoverPoint || !scene.current.visibility.trajectory) { clearHover(); return; }
        const bounds = map.getCanvas().getBoundingClientRect();
        const picked = scene.picking.pick({viewId: "map", target: "trajectory", x: bounds.left + hoverPoint.x, y: bounds.top + hoverPoint.y, radius: POINT_HIT_RADIUS});
        if (picked?.timestamp != null && picked.coordinate) {
          clearTimeout(fallbackTimer);
          fallbackTimer = undefined;
          scene.setCursor({source: "map", timestamp: picked.timestamp, trajectoryIndex: picked.trajectoryIndex, coordinate: [picked.coordinate[0], picked.coordinate[1]]});
        } else if (fallbackTimer === undefined) {
          // A failed GPU readback still permits hover. Coalesce CPU scans of large datasets.
          fallbackTimer = setTimeout(() => {
            fallbackTimer = undefined;
            if (!hoverPoint || map.isMoving() || !scene.current.visibility.trajectory) { clearHover(); return; }
            const nearest = findNearestMapPoint(map, hoverPoint, pointDataset);
            if (nearest) scene.setCursor({source: "map", ...nearest, trajectoryIndex: null});
            else clearHover();
          }, 50);
        }
      });
    };
    map.on("click", handleClick);
    map.on("mousemove", handleHover);
    map.on("mouseout", clearHover);
    map.on("movestart", clearHover);
    return () => {
      clearHover();
      map.off("click", handleClick);
      map.off("mousemove", handleHover);
      map.off("mouseout", clearHover);
      map.off("movestart", clearHover);
    };
  }, [onPointSelect, pointDataset, status, drawMode, scene, astronomyActive]);

  useEffect(() => {
    const pressedKeys = new Set<"w" | "a" | "s" | "d">();
    let animationFrame: number | null = null;
    let previousFrameTime: number | null = null;

    const stopAnimation = () => {
      if (animationFrame !== null) {
        cancelAnimationFrame(animationFrame);
        animationFrame = null;
      }

      previousFrameTime = null;
    };

    const runPanFrame = (frameTime: number) => {
      const map = mapRef.current;

      if (!map || status !== "ready" || pressedKeys.size === 0) {
        stopAnimation();
        return;
      }

      const previousTime = previousFrameTime ?? frameTime;
      const deltaSeconds = Math.min(
        Math.max((frameTime - previousTime) / 1000, 0),
        0.05,
      );
      previousFrameTime = frameTime;

      const horizontal =
        (pressedKeys.has("d") ? 1 : 0) - (pressedKeys.has("a") ? 1 : 0);
      const vertical =
        (pressedKeys.has("s") ? 1 : 0) - (pressedKeys.has("w") ? 1 : 0);
      const length = Math.hypot(horizontal, vertical);

      if (length > 0 && deltaSeconds > 0) {
        const distance = KEYBOARD_PAN_SPEED * deltaSeconds;
        map.panBy(
          [
            (horizontal / length) * distance,
            (vertical / length) * distance,
          ],
          {
            duration: 0,
          },
        );
      }

      animationFrame = requestAnimationFrame(runPanFrame);
    };

    const startAnimation = () => {
      if (animationFrame === null) {
        previousFrameTime = null;
        animationFrame = requestAnimationFrame(runPanFrame);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        !mapRef.current ||
        status !== "ready" ||
        isEditableTarget(event.target) ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      ) {
        return;
      }

      const key = event.key.toLowerCase();

      if (key !== "w" && key !== "a" && key !== "s" && key !== "d") {
        return;
      }

      event.preventDefault();
      pressedKeys.add(key);
      startAnimation();
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();

      if (key !== "w" && key !== "a" && key !== "s" && key !== "d") {
        return;
      }

      pressedKeys.delete(key);

      if (pressedKeys.size === 0) {
        stopAnimation();
      }
    };

    const handleBlur = () => {
      pressedKeys.clear();
      stopAnimation();
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    window.addEventListener("blur", handleBlur);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
      window.removeEventListener("blur", handleBlur);
      pressedKeys.clear();
      stopAnimation();
    };
  }, [status]);

  return (
    <section className="viewport map-viewport">
      {nativeBasemap && <>
        <canvas ref={nativeCanvas} className="map-container native-map-canvas" aria-hidden="true" />
        <canvas className="map-container native-map-hdr" data-native-hdr-output hidden aria-hidden="true" />
      </>}
      {nativeBasemap && astronomy && status === "ready" && mapRef.current &&
        <NativeAstronomyOverlay map={mapRef.current} state={astronomy} scene={scene} onExposure={setLightPollutionExposure}/>}
      <div ref={containerRef} className={astronomyActive ? "map-container astronomy-basemap" : "map-container"} />
      {!nativeBasemap && astronomy && status === "ready" && mapRef.current &&
        <AstronomyOverlay map={mapRef.current} state={astronomy} exposure={lightPollutionExposure} meter={lightPollutionMeter}/>}
      {/* Labels must share the map's gesture container so wheel/drag events reach its handlers. */}
      {status === "ready" && mapRef.current && createPortal(<AnnotationLabels
        map={mapRef.current}
        scene={scene}
        drawing={astronomyActive || drawMode !== "select"}
        onSelect={onAnnotationSelect}
      />, mapRef.current.getCanvasContainer())}

      {status === "loading" && (
        <div className="map-message">
          <strong>{apiKey ? "正在连接 MapTiler" : "正在打开地图"}</strong>
          <span>{apiKey ? "加载全球矢量底图" : "加载本地足迹和标注"}</span>
        </div>
      )}

      {status === "graphics-error" && (
        <div className="map-message map-error" role="status">
          <strong>地图渲染初始化失败</strong>
          <span>请重新启动 ReplayMod Reality 以恢复地图。</span>
        </div>
      )}

      {status === "error" && (
        <div className="map-message map-error">
          <strong>地图载入失败</strong>
          <span>{errorMessage}</span>
          {nativeFailed && <button type="button" onClick={() => setNativeFailed(false)}>重试地图</button>}
          {!nativeUnavailable && <button type="button" onClick={onClearKey}>
            重新配置 Key
          </button>}
        </div>
      )}

      {status === "ready" && legendContainer && createPortal(
        <div className="toolbar-map-legend" aria-label="地图图例">
          {transitStatus && <span role="status">{transitStatus}</span>}
          {pointDataset && <span className="toolbar-point-legend" title={pointDataset.sourceName}>
            <span><i className="footprint-swatch"/>足迹 {pointDataset.footprintPointCount.toLocaleString("zh-CN")}</span>
            <span><i className="photo-swatch"/>照片 {pointDataset.photoPointCount.toLocaleString("zh-CN")}</span>
          </span>}
          {astronomyActive ? <a className="light-pollution-legend" href={lightPollutionColorKey}
            target="_blank" rel="noreferrer" title="David Lorenz · 2025 年光污染图集">
            <span>光污染等级</span><span>0</span>
            <span className="light-pollution-scale">{lightPollutionZones.map(([zone], index) =>
              <i key={zone} title={zone} style={{background: lightPollutionGray(index, lightPollutionExposure)}}/>
            )}</span><span>7b</span>
          </a> : elevationUnavailable ? <span role="status">海拔图层暂不可用</span>
            : nativeBasemap ? null : <TerrainLegend appearance={terrainAppearance}/>}
        </div>, legendContainer
      )}
    </section>
  );
}

interface MapTokenSetupProps {
  onSave: (token: string) => void;
}

export function MapTokenSetup({ onSave }: MapTokenSetupProps) {
  const [token, setToken] = useState("");

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedToken = token.trim();

    if (normalizedToken) {
      onSave(normalizedToken);
    }
  };

  return (
    <section className="viewport token-setup">
      <form className="token-panel" onSubmit={handleSubmit}>
        <span className="token-kicker">在线地图服务</span>
        <h1>连接 MapTiler</h1>
        <p>
          输入 MapTiler API Key。密钥仅保存在这台设备上，不会写入项目文件。
        </p>
        <label htmlFor="maptiler-key">MAPTILER API KEY</label>
        <input
          id="maptiler-key"
          name="maptiler-key"
          type="password"
          value={token}
          placeholder="输入 API Key"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => setToken(event.target.value)}
        />
        <button type="submit" disabled={!token.trim()}>
          连接地图
        </button>
        <a
          href="https://cloud.maptiler.com/account/keys/"
          target="_blank"
          rel="noreferrer"
        >
          打开 MapTiler Key 管理页
        </a>
      </form>
    </section>
  );
}
