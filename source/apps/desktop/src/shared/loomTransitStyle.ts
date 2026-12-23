import type { ExpressionSpecification, FilterSpecification, LineLayerSpecification, VectorSourceSpecification } from "maplibre-gl";
import { TRANSIT_MAX_ZOOM, TRANSIT_MIN_ZOOM, TRANSIT_NETWORKS, TRANSIT_TILE_ORIGIN } from "./transitTiles";

export const loomTransitSources = TRANSIT_NETWORKS.map(network => `urban-transit-${network}`);
const attribution = '<a href="https://loom.cs.uni-freiburg.de/tiles" target="_blank" rel="noopener">LOOM</a> · © <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>';

export function loomTransitSource(index: number): VectorSourceSpecification {
  return {
    type: "vector",
    tiles: [`${TRANSIT_TILE_ORIGIN}/tiles/${TRANSIT_NETWORKS[index]}/geo/{z}/{x}/{y}.mvt`],
    minzoom: TRANSIT_MIN_ZOOM,
    maxzoom: TRANSIT_MAX_ZOOM,
    attribution,
  };
}

export const loomTransitMatchingColors: ExpressionSpecification = ["==", ["get", "color"], ["get", "line-color"]];

export function loomTransitFilter(components: string[]): FilterSpecification {
  return ["all", loomTransitMatchingColors,
    ["in", ["to-string", ["get", "component"]], ["literal", components]]];
}

export function loomTransitLineLayers(visible = true): LineLayerSpecification[] {
  return [true, false].flatMap(casing => loomTransitSources.flatMap(source =>
    ["lines", "inner-connections"].map(part => ({
      id: `${source}-${part}${casing ? "-casing" : ""}`,
      type: "line", source, "source-layer": part, minzoom: TRANSIT_MIN_ZOOM,
      filter: loomTransitFilter([]),
      layout: {"line-cap": "round", "line-join": "round", visibility: visible ? "visible" : "none"},
      paint: {
        "line-color": casing ? "#181b22" : ["to-color", ["concat", "#", ["to-string", ["get", "line-color"]]], "#a49ce0"],
        "line-width": ["interpolate", ["linear"], ["zoom"], TRANSIT_MIN_ZOOM, casing ? 2.45 : 1.35,
          14, casing ? 3.2 : 2, 16, casing ? 3.95 : 2.55, 19, casing ? 4.75 : 3.25],
      },
    }))));
}
