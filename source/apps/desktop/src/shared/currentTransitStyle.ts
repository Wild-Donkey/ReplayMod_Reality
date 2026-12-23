import type { ExpressionSpecification, FilterSpecification, LineLayerSpecification } from "maplibre-gl";

export const CURRENT_TRANSIT_SOURCE = "urban-transit-current";
export const CURRENT_TRANSIT_LAYER_IDS = ["urban-transit-current-casing", "urban-transit-current-lines"] as const;
const constructionValues = [true, "true", 1] as const;
const inService: ExpressionSpecification = ["all",
  ...constructionValues.map((value): ExpressionSpecification => ["!=", ["get", "construction"], value]),
  ["!", ["has", "service"]]];

export const currentTransitOperational: ExpressionSpecification = ["all", inService, ["==", ["get", "main"], true]];
export const currentTransitStationFilter: ExpressionSpecification = ["all", inService, ["==", ["get", "subclass"], "subway"]];

export function currentTransitFilter(networks: readonly string[]): FilterSpecification {
  return ["all", currentTransitOperational, ["in",
    ["coalesce", ["get", "network"], ["get", "operator"], "unnamed"], ["literal", [...networks]]]];
}

export function currentTransitLineLayers(visible = true): LineLayerSpecification[] {
  return CURRENT_TRANSIT_LAYER_IDS.map((id, index) => {
    const casing = index === 0;
    return {id, type: "line", source: CURRENT_TRANSIT_SOURCE, "source-layer": "subway", minzoom: 10,
      filter: currentTransitFilter([]),
      layout: {"line-cap": "round", "line-join": "round", visibility: visible ? "visible" : "none"},
      paint: {
        "line-color": casing ? "#181b22" : ["to-color", ["get", "colour"], "#a49ce0"],
        "line-width": ["interpolate", ["linear"], ["zoom"], 10, casing ? 2.45 : 1.35, 14, casing ? 3.2 : 2, 19, casing ? 4.75 : 3.25],
        "line-offset": ["*", ["coalesce", ["get", "offset"], 0], 3],
      },
    };
  });
}
