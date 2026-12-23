import {terrainExposureSettings, terrainLuminance, terrainToneWindow} from "../../shared/geography";

export const [METER_BINS, METER_MIN, METER_MAX, TERRAIN_EXPOSURE_STOPS, LAND_MIN_LINEAR, OCEAN_MAX_LINEAR] = terrainExposureSettings;
export const METER_RANGE_OFFSET = METER_BINS*2;
export const METER_TONE_OFFSET = METER_RANGE_OFFSET+4;
export const METER_BYTES = (METER_TONE_OFFSET+2)*4;
export function adaptExposure(current: number, target: number, elapsedMs: number) {
  return current + (target - current) * (1 - Math.exp(-Math.max(0, elapsedMs) / 450));
}
export type TerrainRange = readonly [number, number];
export interface TerrainAppearance {
  land: TerrainRange | null;
  depth: TerrainRange | null;
  black: number;
  white: number;
  headroom: number;
  oceanBlack: number;
  oceanWhite: number;
}
export function toneWindowFromHistogram(histogram: Uint32Array, anchorLow = false): readonly [number,number] | null {
  const land = rangeFromMeter(histogram), depth = rangeFromMeter(histogram, true);
  const minimum = Math.min(land?.[0] ?? Infinity, depth ? -depth[1] : Infinity);
  const maximum = Math.max(land?.[1] ?? -Infinity, depth ? -depth[0] : -Infinity);
  return terrainToneWindow(histogram, minimum, maximum, anchorLow);
}

function readRange(meter: Uint32Array, offset: number, ocean: boolean): TerrainRange | null {
  if (!meter[offset + 1]) return null;
  const values = new Float32Array(meter.buffer, meter.byteOffset + offset * 4, 2);
  return [20_000 - values[0], values[1] - (ocean ? 1 : 20_000)];
}

export function rangeFromMeter(meter: Uint32Array, ocean = false): TerrainRange | null {
  return readRange(meter, METER_RANGE_OFFSET + (ocean ? 2 : 0), ocean);
}

export function mappedTerrainLuminance(height: number, black: number, white: number, headroom: number, ocean = height < 0) {
  return terrainLuminance(height, black, white, headroom, Number(ocean));
}

export function materialToneWindow(meter: Uint32Array, ocean = false) {
  const start = ocean ? METER_BINS : 0;
  const offset = METER_RANGE_OFFSET + (ocean ? 2 : 0);
  // Land exposure uses the effective surface (terrain + exaggerated vector
  // buildings), while the public elevation range remains terrain-only.
  const toneOffset = !ocean && meter[METER_TONE_OFFSET + 1] ? METER_TONE_OFFSET : offset;
  const range = readRange(meter, toneOffset, ocean);
  const [low, high] = range ? ocean ? [-range[1], -range[0]] : range : [Infinity, -Infinity];
  return terrainToneWindow(meter.subarray(start, start + METER_BINS), low, high, !ocean);
}
