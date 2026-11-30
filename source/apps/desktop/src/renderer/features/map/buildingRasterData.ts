import type { Feature, MultiPolygon, Polygon } from "geojson";

export const BUILDING_RASTER_SIZE = 256;

export type BuildingFootprint = Feature<Polygon | MultiPolygon>;
export interface BuildingTile { z: number; x: number; y: number }
export interface BuildingRasterJob {
  revision: number;
  features?: readonly BuildingFootprint[];
  tiles: readonly BuildingTile[];
}
export interface BuildingRasterReply {
  revision: number;
  tiles: Array<{tile: BuildingTile; pixels: Uint8Array<ArrayBuffer> | null}>;
}
