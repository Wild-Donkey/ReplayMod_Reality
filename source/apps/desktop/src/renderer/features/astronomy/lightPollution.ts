import type {ObservationPoint} from "./astronomy";
import {lightPollutionAtlas as atlas, lightPollutionCoverage as coverage} from "../../../shared/lightPollutionAtlas";

export const lightPollutionColorKey = `${atlas}/lp/colors.html`;
const cellsPerTile = 600;
const meterTarget = 0.7;
export const defaultLightPollutionExposure = meterTarget;
const encodedPeak = 224;

// Lorenz zones use the ratio of artificial to natural zenith brightness.
const atlasZones = [
  ["0", "#000000", 0.01],
  ["1a", "#222222", 0.06], ["1b", "#424242", 0.11],
  ["2a", "#142f72", 0.19], ["2b", "#2154d8", 0.33],
  ["3a", "#0f5714", 0.58], ["3b", "#1fa12a", 1],
  ["4a", "#6e641e", 1.73], ["4b", "#b8a625", 3],
  ["5a", "#bf641e", 5.2], ["5b", "#fd9650", 9],
  ["6a", "#fb5a49", 15.59], ["6b", "#fb998a", 27],
  ["7a", "#a0a0a0", 46.77], ["7b", "#f2f2f2", Infinity],
] as const;

const grayForZone = (index: number) => Math.round(index * encodedPeak / (atlasZones.length - 1));
export const tilePalette = Float64Array.from(atlasZones.flatMap(([, hex], index) => [Number.parseInt(hex.slice(1), 16), grayForZone(index)]));
export const lightPollutionZones = atlasZones.map(([zone, , upper], index) =>
  [zone, lightPollutionGray(index, defaultLightPollutionExposure), upper] as const
);

export function lightPollutionGray(index: number, exposure: number) {
  const gray = Math.round(255 * grayLevel(index, exposure));
  return `rgb(${gray}, ${gray}, ${gray})`;
}

// Interpolate ascending gray levels using endpoint slopes normalized to the segment.
function graySegment(t: number, startSlope: number, endSlope: number) {
  return t * (startSlope + t * (3 - 2 * startSlope - endSlope + t * (startSlope + endSlope - 2)));
}

function grayLevel(index: number, exposure: number) {
  const level = index / (atlasZones.length - 1);
  const pivot = meterTarget / exposure;
  const highlightWidth = 1 - pivot;
  const highlightRange = Math.min(0.26, 0.8 * highlightWidth);
  const shadowSlope = meterTarget / pivot;
  const highlightSlope = highlightWidth > 0 ? highlightRange / highlightWidth : shadowSlope;
  const anchorSlope = 1.25 * Math.min(shadowSlope, highlightSlope);

  // Give the ends of the ramp more room while matching the slopes at P99.
  const gray = level <= pivot
    ? meterTarget * graySegment(level / pivot, 1.25, anchorSlope / shadowSlope)
    : meterTarget + highlightRange * graySegment((level - pivot) / highlightWidth, anchorSlope / highlightSlope, 1.25);
  return Math.round(255 * gray) / 255;
}

export function lightPollutionZoneGray(zone: typeof atlasZones[number][0], exposure: number) {
  return grayLevel(atlasZones.findIndex(([id]) => id === zone), exposure);
}

export function lightPollutionZoneCode(zone: typeof atlasZones[number][0]) {
  return grayForZone(atlasZones.findIndex(([id]) => id === zone));
}

export function lightPollutionGrayRamp(exposure: number) {
  const ramp = new Float64Array(256);
  const last = atlasZones.length - 1;
  const levels = atlasZones.map((_, index) => grayLevel(index, exposure));
  for (let zone = 0; zone < last; zone++) {
    const start = grayForZone(zone), end = grayForZone(zone + 1);
    for (let code = start; code < end; code++) {
      ramp[code] = levels[zone] + (levels[zone + 1] - levels[zone]) * (code - start) / (end - start);
    }
  }
  ramp.fill(levels[last], encodedPeak);
  return ramp;
}

export async function sampleLightPollution([longitude, latitude]: ObservationPoint, signal: AbortSignal) {
  if (latitude < coverage[1] || latitude >= coverage[3]) return null;
  const east = ((longitude + 180) % 360 + 360) % 360;
  const north = latitude - coverage[1];
  const tileX = Math.floor(east / 5);
  const tileY = Math.floor(north / 5);
  const x = Math.min(cellsPerTile - 1, Math.floor((east - tileX * 5) * 120));
  const y = Math.min(cellsPerTile - 1, Math.floor((north - tileY * 5) * 120));

  const response = await fetch(`${atlas}/binary_tiles/2025/binary_tile_${tileX + 1}_${tileY + 1}.dat.gz`, { signal });
  if (!response.ok || !response.body) throw new Error(`光污染数据加载失败 (${response.status})`);
  const stream = response.body.pipeThrough(new DecompressionStream("gzip"));
  const data = new Int8Array(await new Response(stream).arrayBuffer());
  signal.throwIfAborted();
  if (data.length !== cellsPerTile ** 2 + 1) throw new Error("光污染图块格式异常");

  // The first cell is absolute. The first cell of each subsequent row
  // stores a delta from the row below, and other cells store eastward deltas.
  let compressed = 128 * data[0] + data[1];
  for (let row = 1; row <= y; row++) compressed += data[row * cellsPerTile + 1];
  for (let column = 1; column <= x; column++) compressed += data[y * cellsPerTile + 1 + column];
  const ratio = Math.expm1(0.0195 * compressed) / 39;
  const zone = lightPollutionZones.find(([, , upper]) => ratio < upper) ?? lightPollutionZones.at(-1)!;
  return { zone: zone[0], color: zone[1] };
}
