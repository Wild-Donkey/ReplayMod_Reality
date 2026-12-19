import type { Polygon } from "geojson";

export interface TerrainTilePosition { z: number; x: number; y: number }
export interface WaterShape { ocean: boolean; rings: Polygon["coordinates"] }

export interface TerrainTileRequest {
  image: Uint8Array;
  tile: TerrainTilePosition;
  ocean: boolean;
  mask: boolean;
}

export interface PreparedTerrainTile {
  width: number;
  height: number;
  numeric: Float32Array<ArrayBuffer>;
}

export type TerrainTileQuery =
  | { kind: "prepare"; request: TerrainTileRequest; water?: readonly WaterShape[] }
  | { kind: "sample"; image: Uint8Array; coordinates: Float64Array }
  | { kind: "light-pollution"; image: Uint8Array; palette: Float64Array }
  | { kind: "light-pollution-exposure"; samples: Uint8Array; target: number; peak: number }
  | { kind: "twilight"; columns: number; rows: number; width: number; height: number; vectors: Float64Array; sun: Float64Array; thresholds: Float64Array }
  | { kind: "astronomy-water"; width: number; height: number; viewWidth: number; viewHeight: number; rings: Float64Array[] }
  | { kind: "astronomy-tile"; image: Uint8Array; palette: Float64Array; tile: TerrainTilePosition }
  | { kind: "astronomy-frame"; width: number; height: number; columns: number; rows: number; zoom: number;
      layout: Float64Array; ramp: Float64Array; zones: Float64Array; grid: Float64Array;
      twilight: Uint8Array; water: Uint8Array; rays: Float64Array }
  | { kind: "locate"; zoom: number; coordinates: Float64Array };
