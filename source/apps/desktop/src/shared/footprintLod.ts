export const FOOTPRINT_LOD_CHANNEL = "map:footprint-lod";
export const CLOSE_FOOTPRINT_LOD_CHANNEL = "map:footprint-lod-close";

export const footprintLodModes = ["points", "line", "coarse"] as const;
export type FootprintLod = typeof footprintLodModes[number];

export interface FootprintLodSamples {
  coordinates: Float64Array;
  timestamps: Float64Array;
}

export interface FootprintLodView {
  previous: FootprintLod;
  zoom: number;
  latitude: number;
  diameter: number;
  west: number;
  east: number;
  south: number;
  north: number;
  nativePaths?: boolean;
}

export interface FootprintLodResult {
  lod: FootprintLod;
  coordinates?: Float64Array;
  paths?: [number, number][][];
}
