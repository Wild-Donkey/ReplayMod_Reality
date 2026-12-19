import type { LayerSpecification } from "maplibre-gl";

export const TRANSIT_STATION_SOURCE = "urban-transit-station-points";
export const TRANSIT_STATION_ZOOM = 11;

export function transitStationLayers(textFont?: string[]): LayerSpecification[] {
  return [{
    id: "urban-transit-stations",
    type: "circle", source: TRANSIT_STATION_SOURCE, minzoom: TRANSIT_STATION_ZOOM,
    filter: ["==", ["geometry-type"], "Point"],
    paint: {
      "circle-radius": ["case", ["get", "interchange"], 3, 2.5],
      "circle-color": ["case", ["get", "interchange"], "#ffffff", ["get", "color"]],
      "circle-stroke-width": ["case", ["get", "interchange"], 1.5, 1.25],
      "circle-stroke-color": "#000000",
      "circle-pitch-scale": "viewport",
      "circle-pitch-alignment": "viewport",
    },
  }, {
    id: "urban-transit-station-labels",
    type: "symbol", source: TRANSIT_STATION_SOURCE, minzoom: 15,
    filter: ["==", ["geometry-type"], "Point"],
    layout: {
      "text-field": ["get", "name"],
      ...(textFont ? {"text-font": textFont} : {}),
      "text-size": ["interpolate", ["linear"], ["zoom"], 15, 10, 18, 12],
      "text-variable-anchor": ["top", "bottom", "left", "right"],
      "text-radial-offset": 0.65,
      "text-padding": 3,
      "text-max-width": 9,
    },
    paint: {"text-color": "#e6e9ef", "text-halo-color": "#191c23", "text-halo-width": 1.25},
  }];
}
