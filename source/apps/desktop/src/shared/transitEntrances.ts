import type { FeatureCollection, Point } from "geojson";
import type { FilterSpecification, LayerSpecification } from "maplibre-gl";

export const ENTRANCE_ZOOM = 17;
export const TRANSIT_ENTRANCE_SOURCE = "urban-transit-entrances";
export const transitEntranceFilter: FilterSpecification = ["==", ["get", "subclass"], "subway_entrance"];

export type TransitEntrances = FeatureCollection<Point, {ref: string}>;

export function entranceBasemapSource(layers: readonly LayerSpecification[]) {
  const template = layers.find(layer => "source-layer" in layer && layer["source-layer"] === "poi")
    ?? layers.find(layer => "source-layer" in layer && layer["source-layer"] === "transportation");
  return template && "source" in template && typeof template.source === "string" ? template.source : undefined;
}
