import type { Map as GLMap } from "maplibre-gl";
import { networkHull, networkFillsViewport, type NetworkPoint } from "../../shared/geography";
import { currentTransitStationPoints, operationalTransit } from "./currentTransitStations";
import type { TransitFeature } from "./transitStations";

import { CURRENT_TRANSIT_SOURCE, CURRENT_TRANSIT_LAYER_IDS, currentTransitFilter, currentTransitLineLayers,
  currentTransitOperational } from "../../../shared/currentTransitStyle";

export function addCurrentTransit(map: GLMap, apiKey: string, before?: string) {
  map.addSource(CURRENT_TRANSIT_SOURCE, {type: "vector", url: `https://api.maptiler.com/tiles/v4/tiles.json?key=${encodeURIComponent(apiKey)}`});
  for (const layer of currentTransitLineLayers()) map.addLayer(layer, before);
  // Retain route refs and station POIs for deriving the shared station circles.
  map.addLayer({id: "urban-transit-current-route-feed", type: "line", source: CURRENT_TRANSIT_SOURCE, "source-layer": "subway_label", minzoom: 10,
    filter: currentTransitOperational, paint: {"line-width": 0, "line-opacity": 0}}, before);
  map.addLayer({id: "urban-transit-current-station-feed", type: "circle", source: CURRENT_TRANSIT_SOURCE, "source-layer": "poi_station", minzoom: 11,
    filter: ["==", ["get", "subclass"], "subway"], paint: {"circle-radius": 0, "circle-opacity": 0}}, before);
  const hulls = new Map<string, NetworkPoint[]>();
  let available = false, signature = "", visible: string[] = [];
  const query = (sourceLayer: string): TransitFeature[] => (map.getStyle()?.sources[CURRENT_TRANSIT_SOURCE]
    ? map.querySourceFeatures(CURRENT_TRANSIT_SOURCE, {sourceLayer}) : [])
    .map(feature => ({source: CURRENT_TRANSIT_SOURCE, sourceLayer, geometry: feature.geometry, properties: feature.properties}));
  const update = (collect: boolean) => {
    if (!map.getStyle()?.sources[CURRENT_TRANSIT_SOURCE]) return false;
    if (collect) {
      const points = new Map<string, NetworkPoint[]>();
      const lines = query("subway").filter(feature => operationalTransit(feature.properties) && feature.properties?.main === true);
      available = map.getZoom() >= 10 && lines.length > 0;
      for (const line of lines) {
        const network = String(line.properties?.network ?? line.properties?.operator ?? "unnamed");
        const vertices = points.get(network) ?? [];
        const geometry = line.geometry;
        const coordinates = geometry.type === "LineString" ? geometry.coordinates : geometry.type === "MultiLineString" ? geometry.coordinates.flat() : [];
        for (const point of coordinates) vertices.push([point[0], point[1]]);
        points.set(network, vertices);
      }
      for (const [network, vertices] of points) hulls.set(network, networkHull([...(hulls.get(network) ?? []), ...vertices]));
    }
    const canvas = map.getCanvas();
    const next = [...hulls].filter(([, hull]) => networkFillsViewport(hull.map(coordinate => {
      const point = map.project(coordinate); return [point.x, point.y];
    }), canvas.clientWidth, canvas.clientHeight)).map(([network]) => network).sort();
    const serialized = JSON.stringify(next);
    if (serialized === signature) return false;
    signature = serialized; visible = next;
    for (const id of CURRENT_TRANSIT_LAYER_IDS) map.setFilter(id, currentTransitFilter(visible));
    return true;
  };
  return {
    source: CURRENT_TRANSIT_SOURCE,
    available: () => map.getZoom() >= 10 && available,
    visible: () => visible.length > 0,
    update,
    stations: () => currentTransitStationPoints(query("poi_station"), query("subway_label").filter(line =>
      visible.includes(String(line.properties?.network ?? line.properties?.operator ?? "unnamed")))),
  };
}
