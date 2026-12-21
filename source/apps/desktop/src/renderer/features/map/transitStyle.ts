import { TRANSIT_STATION_SOURCE, TRANSIT_STATION_ZOOM, transitStationLayers } from "../../../shared/transitStationStyle";
import type { Map as MapLibreMap, MapSourceDataEvent, GeoJSONSource } from "maplibre-gl";
import { transitStationPoints, type TransitFeature } from "./transitStations";
import { addCurrentTransit } from "./currentTransit";
import { networkHull, networkFillsViewport, type NetworkPoint } from "../../shared/geography";
import { addTransitEntranceLayers } from "./transitEntrances";
import { loomTransitFilter, loomTransitLineLayers, loomTransitSource, loomTransitSources } from "../../../shared/loomTransitStyle";

export function addUrbanTransitLayers(map: MapLibreMap, apiKey?: string) {
  const symbols = map.getStyle().layers.filter(layer => layer.type === "symbol");
  const before = symbols[0]?.id;
  const textFont = symbols.find(layer => Array.isArray(layer.layout?.["text-font"])
    && layer.layout["text-font"].every(item => typeof item === "string"))?.layout?.["text-font"];
  const sources = loomTransitSources;
  sources.forEach((source, index) => map.addSource(source, loomTransitSource(index)));
  const lineLayers = loomTransitLineLayers();
  for (const layer of lineLayers) map.addLayer(layer, before);

  const current = apiKey ? addCurrentTransit(map, apiKey, before) : undefined;
  map.addSource(TRANSIT_STATION_SOURCE, {type: "geojson", data: {type: "FeatureCollection", features: []}});
  for (const layer of transitStationLayers(textFont as string[] | undefined)) map.addLayer(layer, before);

  const boundaries = new Map<string, Map<string, NetworkPoint[]>>();
  const visibleComponents = new Map<string, string[]>();
  const updateNetworkScale = (collect = false) => {
    const currentChanged = current?.update(collect) ?? false;
    let loomChanged = false;
    const canvas = map.getCanvas();
    for (const source of sources) {
      const networks = boundaries.get(source) ?? new Map<string, NetworkPoint[]>();
      boundaries.set(source, networks);
      if (collect) {
        const additions = new Map<string, NetworkPoint[]>();
        for (const feature of map.querySourceFeatures(source, {sourceLayer: "lines"})) {
          const component = String(feature.properties.component ?? "");
          if (!component || feature.properties.color !== feature.properties["line-color"]) continue;
          const geometry = feature.geometry;
          const coordinates = geometry.type === "LineString" ? geometry.coordinates
            : geometry.type === "MultiLineString" ? geometry.coordinates.flat() : [];
          const points = additions.get(component) ?? [];
          for (const coordinate of coordinates) points.push([coordinate[0], coordinate[1]]);
          additions.set(component, points);
        }
        for (const [component, points] of additions) {
          networks.set(component, networkHull([...(networks.get(component) ?? []), ...points]));
        }
      }
      const preferCurrent = source === "urban-transit-subway-lightrail" && current?.available();
      const visible = preferCurrent ? [] : [...networks].filter(([, hull]) => networkFillsViewport(hull.map(coordinate => {
        const point = map.project(coordinate);
        return [point.x, point.y];
      }), canvas.clientWidth, canvas.clientHeight)).map(([component]) => component).sort();
      if (JSON.stringify(visible) === JSON.stringify(visibleComponents.get(source))) continue;
      loomChanged = true;
      visibleComponents.set(source, visible);
      for (const layer of lineLayers) if (layer.source === source) map.setFilter(layer.id, loomTransitFilter(visible));
    }
    return currentChanged || loomChanged;
  };
  const onMove = () => { if (updateNetworkScale()) updateStations(); };
  const onIdle = () => { updateNetworkScale(true); updateStations(); };
  map.on("move", onMove);
  map.on("resize", onMove);
  let signature = "";
  let frame: number | undefined;
  const updateStations = () => {
    if (map.getZoom() < TRANSIT_STATION_ZOOM) return;
    const stations: TransitFeature[] = [];
    const lines: TransitFeature[] = [];
    for (const source of sources) {
      for (const sourceLayer of ["stations", "inner-connections", "lines"]) {
        const target = sourceLayer === "stations" ? stations : lines;
        for (const feature of map.querySourceFeatures(source, {sourceLayer})) {
          const currentFallback = source === "urban-transit-subway-lightrail" && current?.available();
          if (currentFallback && !current?.visible()) continue;
          if (!currentFallback && !visibleComponents.get(source)?.includes(String(feature.properties.component ?? ""))) continue;
          target.push({source, sourceLayer, geometry: feature.geometry, properties: feature.properties});
        }
      }
    }
    const points = transitStationPoints(stations, lines);
    if (current?.available()) {
      const fresh = current.stations().features;
      points.features = points.features.filter(feature => !fresh.some(replacement =>
        replacement.properties.name === feature.properties.name && Math.hypot(
          (replacement.geometry.coordinates[0] - feature.geometry.coordinates[0]) * Math.cos(feature.geometry.coordinates[1] * Math.PI / 180),
          replacement.geometry.coordinates[1] - feature.geometry.coordinates[1],
        ) * 111320 < 150));
      points.features.push(...fresh);
    }
    const next = JSON.stringify(points);
    if (next === signature) return;
    signature = next;
    map.getSource<GeoJSONSource>(TRANSIT_STATION_SOURCE)?.setData(points);
  };
  const schedule = (event: MapSourceDataEvent) => {
    if (!event.sourceId || !(sources.includes(event.sourceId) || event.sourceId === current?.source) ||
        frame !== undefined) return;
    frame = requestAnimationFrame(() => { frame = undefined; updateNetworkScale(true); updateStations(); });
  };
  map.on("sourcedata", schedule);
  map.on("idle", onIdle);
  addTransitEntranceLayers(map, before, apiKey);
  map.once("remove", () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    map.off("sourcedata", schedule);
    map.off("idle", onIdle);
    map.off("move", onMove);
    map.off("resize", onMove);
  });
}
