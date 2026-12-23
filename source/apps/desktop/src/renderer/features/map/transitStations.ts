import type { FeatureCollection, Geometry, Point } from "geojson";
import { transitStationGeojson } from "../../shared/geography";

export interface TransitFeature {
  source: string;
  sourceLayer?: string;
  geometry: Geometry;
  properties: Record<string, unknown> | null;
}

export interface TransitStationInput {
  stations: TransitFeature[];
  lines: TransitFeature[];
}

type StationProperties = {name: string; color: string; interchange: boolean};

export function transitStationPoints(loom: TransitStationInput, current?: TransitStationInput): FeatureCollection<Point, StationProperties> {
  return JSON.parse(transitStationGeojson(JSON.stringify({loom, current})));
}
