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

export function decodeFootprintPaths(values: Float64Array): [number, number][][] {
  const paths: [number, number][][] = [];
  for (let offset = 0; offset < values.length;) {
    const count = values[offset++];
    if (!Number.isSafeInteger(count) || count < 2 || count > (values.length - offset) / 2) {
      throw new Error("Invalid native footprint path");
    }
    const path: [number, number][] = [];
    for (let i = 0; i < count; i++) {
      path.push([values[offset], values[offset + 1]]);
      offset += 2;
    }
    paths.push(path);
  }
  return paths;
}
