import type {FeatureCollection, Geometry} from "geojson";
import type {ExpressionSpecification, LayerSpecification, StyleSpecification} from "maplibre-gl";
import type {NativeTerrainRamps} from "./interactiveFrame";
import {buildingOpacity, compositeRoadLayers, elevationBuildingLayer, isBuildingLayer, isRoadLayer, ROAD_OPACITY_SCALE} from "./basemapStyle";
import {elevationTileJSON} from "./elevationSource";
import {photoPointRadiusStops} from "./mapPhotoStyle";
import {TRANSIT_STATION_SOURCE, transitStationLayers} from "./transitStationStyle";
import {loomTransitLineLayers, loomTransitMatchingColors, loomTransitSource, loomTransitSources} from "./loomTransitStyle";
import {entranceBasemapSource, ENTRANCE_ZOOM, TRANSIT_ENTRANCE_SOURCE, transitEntranceFilter} from "./transitEntrances";
import {CURRENT_TRANSIT_SOURCE, currentTransitLineLayers, currentTransitOperational, currentTransitStationFilter} from "./currentTransitStyle";

export interface NativeBasemapVisibility {roads: boolean; buildings: boolean; elevation: boolean; transit?: boolean}
export type InteractiveMapOverlay = "cursor" | "flights" | "airports";
export const AIRPORT_MIN_ZOOM = 10;

export function styleWithNativeViewportOverlays(style: StyleSpecification, maplibreFootprints = false): StyleSpecification {
  const cursor = "replaymod-cursor";
  const flights = "replaymod-flights";
  const airports = "replaymod-airports";
  const empty = {type: "geojson" as const, data: {type: "FeatureCollection" as const, features: []}};
  const footprints = "replaymod-footprints";
  const footprintLayers: LayerSpecification[] = maplibreFootprints ? [
    {id: footprints, type: "line", source: footprints, paint: {"line-color": "#42dcff", "line-width": 2}},
    {id: `${footprints}-points`, type: "circle", source: footprints, paint: {"circle-color": "#42dcff", "circle-radius": 2}},
  ] : [];
  return {...style, sources: {...style.sources, [cursor]: empty, [flights]: empty, [airports]: empty,
    ...(maplibreFootprints ? {[footprints]: empty} : {})}, layers: [
    ...style.layers,
    ...footprintLayers,
    {id: flights, type: "line", source: flights, filter: ["==", ["geometry-type"], "LineString"],
      layout: {"line-cap": "round", "line-join": "round"}, paint: {"line-color": "#22ebff",
        "line-width": ["interpolate", ["linear"], ["zoom"], 5, .625, 14, 2.4]}},
    {id: `${flights}-arrows`, type: "fill", source: flights, filter: ["==", ["geometry-type"], "Polygon"],
      paint: {"fill-color": "#a8f7ff"}},
    {id: `${flights}-glow`, type: "circle", source: flights, filter: ["==", ["geometry-type"], "Point"],
      paint: {"circle-color": "#22ebff", "circle-radius": ["get", "bloom"], "circle-opacity": ["get", "opacity"], "circle-blur": 1}},
    {id: `${flights}-core`, type: "circle", source: flights, filter: ["==", ["geometry-type"], "Point"],
      paint: {"circle-color": "#e2fcff", "circle-radius": ["get", "core"], "circle-blur": .35}},
    {id: `${airports}-icon`, type: "symbol", source: airports, minzoom: AIRPORT_MIN_ZOOM,
      layout: {"text-field": "✈︎", "text-font": ["Segoe UI Symbol"], "text-size": 22, "text-allow-overlap": true},
      paint: {"text-color": "#c9f7ff", "text-halo-color": "#08111c", "text-halo-width": 1}},
    {id: `${airports}-label`, type: "symbol", source: airports, minzoom: AIRPORT_MIN_ZOOM,
      layout: {"text-field": ["get", "name"], "text-font": ["Segoe UI Semibold"], "text-size": 12,
        "text-anchor": "top", "text-offset": [0, 1], "text-allow-overlap": true},
      paint: {"text-color": "#e9f4ff", "text-halo-color": "#08111c", "text-halo-width": 1}},
    {id: cursor, type: "circle", source: cursor, paint: {"circle-radius": 5, "circle-color": "#ff958c",
      "circle-stroke-color": "#fff", "circle-stroke-width": 2}},
  ]};
}

export const offlineNativeBasemapStyle: StyleSpecification = {
  version: 8,
  sources: {},
  layers: [{id: "background", type: "background", paint: {"background-color": "#1e1e1e"}}],
};

export function styleWithNativeTransit(style: StyleSpecification, apiKey: string, visible: boolean): StyleSpecification {
  const layers = [...style.layers];
  const firstSymbol = layers.findIndex(layer => layer.type === "symbol");
  const font = layers.find(layer => layer.type === "symbol" && Array.isArray(layer.layout?.["text-font"])
    && layer.layout["text-font"].every(value => typeof value === "string"));
  const textFont = font?.type === "symbol" ? font.layout?.["text-font"] as string[] : undefined;
  const entranceBase = entranceBasemapSource(layers);
  const stations = transitStationLayers(textFont).map(layer => ({
    ...layer, layout: {...layer.layout, visibility: visible ? "visible" as const : "none" as const},
  }));
  layers.splice(firstSymbol < 0 ? layers.length : firstSymbol, 0,
    ...loomTransitLineLayers(visible), ...currentTransitLineLayers(visible), ...stations);
  layers.push({
    id: "urban-transit-native-entrances-feed", type: "circle", source: CURRENT_TRANSIT_SOURCE,
    "source-layer": "poi_station", minzoom: ENTRANCE_ZOOM, filter: transitEntranceFilter,
    layout: {visibility: visible ? "visible" : "none"}, paint: {"circle-radius": 0, "circle-opacity": 0},
  }, {
    id: "urban-transit-native-entrances-labels",
    type: "symbol", source: TRANSIT_ENTRANCE_SOURCE, minzoom: ENTRANCE_ZOOM,
    layout: {
      visibility: visible ? "visible" : "none",
      "text-field": ["case", ["!=", ["get", "ref"], ""], ["get", "ref"], "↗"],
      ...(textFont ? {"text-font": textFont} : {}),
      "text-size": 11, "text-padding": 3,
    },
    paint: {"text-color": "#ffffff", "text-halo-color": "#355e75", "text-halo-width": 2},
  });
  return {...style, layers, metadata: {...(typeof style.metadata === "object" ? style.metadata : {}), "replaymod:transit-filters": {
    currentLines: currentTransitOperational, currentStations: currentTransitStationFilter, loomLines: loomTransitMatchingColors,
    entrances: transitEntranceFilter, entranceZoom: ENTRANCE_ZOOM, entranceBase,
  }}, sources: {...style.sources,
    ...Object.fromEntries(loomTransitSources.map((source, index) => [source, loomTransitSource(index)])),
    [TRANSIT_ENTRANCE_SOURCE]: {type: "geojson", data: {type: "FeatureCollection", features: []}},
    [TRANSIT_STATION_SOURCE]: {type: "geojson", data: {type: "FeatureCollection", features: []}},
    [CURRENT_TRANSIT_SOURCE]: {type: "vector", url: `https://api.maptiler.com/tiles/v4/tiles.json?key=${encodeURIComponent(apiKey)}`},
  }};
}

export const nativeTerrainDefaults: NativeTerrainRamps = {
  land: [[-1000, "#191919"], [0, "#292929"], [650, "#444444"], [1400, "#565656"],
    [2600, "#747474"], [5000, "#ababab"], [9000, "#dedede"]],
  ocean: [[-12000, "#0e0e0e"], [-10000, "#101010"], [-7500, "#121212"], [-5000, "#131313"],
    [-2500, "#141414"], [0, "#141414"]],
};
const minimapOceanStops = [[-12000, "#090d12"], [-6500, "#111820"], [-3500, "#192531"], [-1000, "#25343e"],
  [-250, "#31414a"], [0, "#3e5058"]] as const;

function terrainLayers(style: StyleSpecification, apiKey: string, minimap: boolean): StyleSpecification {
  const source = "replaymod-land-elevation";
  const ocean = "replaymod-ocean-depth";
  const relief: LayerSpecification = {id: source, type: "color-relief", source, paint: {
    "color-relief-color": ["interpolate", ["linear"], ["elevation"],
      ...nativeTerrainDefaults.land.flat()],
    "color-relief-opacity": .85,
  }};
  const layers = [...style.layers];
  const water = layers.findIndex(layer => layer.type === "fill" && layer["source-layer"] === "water");
  const foreground = layers.findIndex(layer => layer.type === "line" || layer.type === "symbol");
  const before = water < 0 ? foreground : foreground < 0 ? water : Math.min(water, foreground);
  layers.splice(before < 0 ? layers.length : before, 0, relief);
  const lastWater = layers.reduce((last, layer, index) => layer.type === "fill" && layer["source-layer"] === "water" ? index : last, -1);
  // Depth contours are clipped to the sea. The raw ocean DEM also contains
  // negative inland elevations, which must not be painted as bathymetry.
  layers.splice(lastWater < 0 ? layers.indexOf(relief) + 1 : lastWater + 1, 0, {
    id: ocean, type: "fill", source: ocean, "source-layer": "contour",
    filter: ["has", "depth"], paint: {
      "fill-color": ["interpolate", ["linear"], ["to-number", ["get", "depth"]],
        ...(minimap ? minimapOceanStops : nativeTerrainDefaults.ocean).flat()],
      "fill-antialias": false,
    },
  });
  return {...style, layers, sources: {...style.sources,
    [source]: {type: "raster-dem", encoding: "mapbox", url: elevationTileJSON("terrain-rgb-v2", apiKey), tileSize: 512},
    [ocean]: {type: "vector", url: `https://api.maptiler.com/tiles/ocean/tiles.json?key=${encodeURIComponent(apiKey)}`},
  }};
}

const MINIMAP_ROAD_OPACITY = 0.56;

export function nativeBasemapStyle(style: StyleSpecification, visibility: NativeBasemapVisibility, apiKey: string,
  minimap = false): StyleSpecification {
  const roads = visibility.roads ? compositeRoadLayers(style.layers, minimap ? MINIMAP_ROAD_OPACITY : ROAD_OPACITY_SCALE) : [];
  const building = visibility.buildings ? elevationBuildingLayer(style.layers) : undefined;
  const layers = style.layers.map((layer): LayerSpecification => {
    if (!minimap && layer.type === "fill" && layer["source-layer"] === "water") {
      if (/shadow/i.test(layer.id)) return {...layer, layout: {...layer.layout, visibility: "none" as const}};
      const isOcean: ExpressionSpecification = ["==", ["get", "class"], "ocean"];
      // Keep the original freshwater veil over land elevation. The ocean mask also
      // covers shallows for which the depth source supplies no contour.
      return {...layer, paint: {...layer.paint, "fill-color": ["case", isOcean, "#141414", "#000000"],
        "fill-translate": [0, 0] as [number, number], "fill-opacity": ["case", isOcean, 1, .2 + .8 * (100 / 11000) ** .92],
        "fill-outline-color": "rgba(0,0,0,0)"}};
    }
    if (!isBuildingLayer(layer) && !(isRoadLayer(layer) && (!visibility.roads || roads.length))) return layer;
    return {...layer, layout: {...layer.layout, visibility: "none" as const}};
  });
  const labels = layers.findIndex(layer => layer.type === "symbol");
  layers.splice(labels < 0 ? layers.length : labels, 0, ...roads,
    ...(building ? [{...building, paint: {"fill-color": "#fff", "fill-opacity": buildingOpacity}}] : []));
  const base = {...style, layers};
  return visibility.elevation ? terrainLayers(base, apiKey, minimap) : base;
}

export type NativeBasemapLayerGroup = "roads" | "buildings" | "elevation";

export function nativeViewportBasemapStyle(provider: StyleSpecification, visibility: NativeBasemapVisibility, apiKey: string,
  minimap = false) {
  const style = nativeBasemapStyle(provider, {roads: true, buildings: true, elevation: true}, apiKey, minimap);
  const layersByGroup: Record<NativeBasemapLayerGroup, string[]> = {roads: [], buildings: [], elevation: []};
  const layers = style.layers.map(layer => {
    if (layer.layout?.visibility === "none") return layer;
    const group = layer.id === "replaymod-land-elevation" || layer.id === "replaymod-ocean-depth" ? "elevation"
      : layer.id === "elevation-buildings" ? "buildings"
      : layer.id.startsWith("road-composite-") || isRoadLayer(layer) ? "roads" : undefined;
    if (!group) return layer;
    layersByGroup[group].push(layer.id);
    return visibility[group] ? layer : {...layer, layout: {...layer.layout, visibility: "none" as const}};
  });
  return {style: {...style, layers}, layersByGroup};
}

export function annotationLayers(source: string, prefix: string, includePhotos: boolean): LayerSpecification[] {
  const color: ExpressionSpecification = ["to-color", ["get", "color"], "#55cfff"];
  const selected: ExpressionSpecification = ["boolean", ["get", "selected"], false];
  return [
    {id: `${prefix}-routes`, type: "line", source, filter: ["==", ["geometry-type"], "LineString"],
      layout: {"line-cap": "round", "line-join": "round"},
      paint: {"line-color": color, "line-width": ["case", selected, 3, 2]}},
    {id: `${prefix}-points`, type: "circle", source,
      filter: includePhotos
        ? ["all", ["==", ["geometry-type"], "Point"], ["!=", ["get", "role"], "photo"]]
        : ["==", ["geometry-type"], "Point"],
      paint: {"circle-color": color, "circle-radius": ["case", selected, 4, 2.5],
        "circle-stroke-color": "#fff", "circle-stroke-width": 0.75}},
  ];
}

export function styleWithAnnotations(style: StyleSpecification, annotations: FeatureCollection<Geometry>): StyleSpecification {
  const source = "replaymod-annotations";
  if (Object.hasOwn(style.sources, source) || style.layers.some(({id}) => id.startsWith(`${source}-`))) {
    throw new Error("底图样式已占用标注图层标识。");
  }
  return {
    ...style,
    sources: {...style.sources, [source]: {type: "geojson", data: annotations}},
    layers: [...style.layers,
      {id: `${source}-photos`, type: "circle", source, filter: ["==", ["get", "role"], "photo"],
        paint: {"circle-color": "#ffe36e", "circle-opacity": .82, "circle-radius": ["interpolate", ["linear"], ["zoom"], ...photoPointRadiusStops],
          "circle-blur": .15}},
      ...annotationLayers(source, source, true),
    ],
  };
}
