import { addProtocol, MercatorCoordinate, type ExpressionSpecification, type Map as GLMap } from "maplibre-gl";
import { measureLightPollutionExposure, prepareLightPollutionTile } from "../map/terrainTileClient";
import { daylightDisplayZones, type ObservationPoint } from "./astronomy";
import {lightPollutionAtlas as atlas, lightPollutionCoverage as coverage, lightPollutionMaxZoom as maxTileZoom,
  lightPollutionRasterTiles as rasterTiles} from "../../../shared/lightPollutionAtlas";

export const lightPollutionSource = "astronomy-light-pollution";
export const lightPollutionColorKey = `${atlas}/lp/colors.html`;
const classTileProtocol = "light-pollution-class-tile";
const cellsPerTile = 600;
const meterSize = 64;
const meterTarget = 0.7;
export const defaultLightPollutionExposure = meterTarget;
const encodedPeak = 224;
const meterTiles = new Map<string, Uint8Array>();

addProtocol(classTileProtocol, async ({url}, {signal}) => {
  const tile = url.slice(url.lastIndexOf("/") + 1);
  let response = await fetch(`${rasterTiles}/${tile}`, {signal});
  // The atlas omits dark raster tiles and serves a separate black tile for them.
  if (response.status === 404) response = await fetch(`${rasterTiles}/black.png`, {signal});
  if (!response.ok) throw new Error(`光污染瓦片加载失败 (${response.status})`);
  const result = await prepareLightPollutionTile(new Uint8Array(await response.arrayBuffer()), tilePalette, signal);
  signal.throwIfAborted();
  const sampleBytes = meterSize ** 2;
  if (result.byteLength <= sampleBytes) throw new Error("光污染瓦片数据不完整");
  meterTiles.delete(tile);
  meterTiles.set(tile, result.slice(0, sampleBytes));
  if (meterTiles.size > 256) meterTiles.delete(meterTiles.keys().next().value!);
  return {data: result.slice(sampleBytes).buffer};
});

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

export const lightPollutionMeterGrid = { width: 32, height: 24 };
export type LightPollutionMeter = { ambient?: Uint8ClampedArray; refresh?: () => void };

function exposureRamp(exposure: number): ExpressionSpecification {
  return ["interpolate", ["linear"], ["elevation"],
    ...atlasZones.flatMap((_, index) => [grayForZone(index), lightPollutionGray(index, exposure)]),
  ] as ExpressionSpecification;
}

function collectExposureSamples(map: GLMap, ambient: Uint8ClampedArray | undefined) {
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  const zoom = Math.min(maxTileZoom, Math.max(0, Math.round(map.getZoom() - 1)));
  const { width: columns, height: rows } = lightPollutionMeterGrid;
  const samples = new Uint8Array(columns * rows);
  let available = 0;
  const daylightFloor = lightPollutionZoneCode(daylightDisplayZones.water);
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const ambientCode = ambient?.[(row * columns + column) * 4] ?? 0;
      if (ambientCode >= daylightFloor) {
        samples[available++] = ambientCode;
        continue;
      }
      const point = map.unproject([(column + 0.5) * width / columns, (row + 0.5) * height / rows]).wrap();
      if (point.lat < coverage[1] || point.lat >= coverage[3]) {
        samples[available++] = ambientCode;
        continue;
      }
      const coordinate = MercatorCoordinate.fromLngLat(point);
      let pollution: number | undefined;
      for (let z = zoom; z >= 0; z--) {
        const scale = 2 ** z;
        const x = ((coordinate.x % 1) + 1) % 1 * scale;
        const y = coordinate.y * scale;
        const tile = meterTiles.get(`tile_${z}_${Math.floor(x)}_${Math.floor(y)}.png`);
        if (!tile) continue;
        pollution = tile[Math.floor((y % 1) * meterSize) * meterSize + Math.floor((x % 1) * meterSize)];
        break;
      }
      if (pollution !== undefined || ambientCode > 0) {
        samples[available++] = Math.max(pollution ?? 0, ambientCode);
      }
    }
  }
  return samples.subarray(0, available);
}

export function addLightPollutionLayer(map: GLMap, onExposure: (exposure: number) => void, meter: LightPollutionMeter) {
  map.addSource(lightPollutionSource, {
    // Use the DEM color-ramp renderer for the encoded class values.
    type: "raster-dem",
    encoding: "custom",
    redFactor: 65536, greenFactor: 256, blueFactor: 1, baseShift: 0,
    tiles: [`${classTileProtocol}://tiles/tile_{z}_{x}_{y}.png`],
    attribution: '<a href="https://djlorenz.github.io/astronomy/lp/" target="_blank" rel="noreferrer">David Lorenz · Light Pollution Atlas 2025</a>',
    tileSize: 1024,
    // The source uses 1024 px tiles, with URL zoom two levels below Leaflet’s.
    maxzoom: maxTileZoom,
    bounds: [...coverage],
  });
  const before = map.getStyle().layers.find(layer => layer.type !== "background")?.id;
  map.addLayer({
    id: lightPollutionSource,
    type: "color-relief",
    source: lightPollutionSource,
    paint: { resampling: "nearest", "color-relief-color": exposureRamp(meterTarget) },
  }, before);

  let target = meterTarget;
  let exposure = meterTarget;
  let presented = meterTarget;
  let lastFrame = 0;
  let frame = 0;
  let needsMetering = false;
  let metering = false;
  const controller = new AbortController();
  onExposure(meterTarget);
  const animate = (now: number) => {
    frame = 0;
    if (needsMetering && !metering) {
      needsMetering = false;
      metering = true;
      const samples = collectExposureSamples(map, meter.ambient);
      void measureLightPollutionExposure(samples, meterTarget, encodedPeak, controller.signal)
        .then(next => {
          if (!controller.signal.aborted && !needsMetering && next !== null) target = next;
        }).catch(error => {
          if (!controller.signal.aborted) console.warn("光污染曝光计算失败", error);
        }).finally(() => {
          metering = false;
          if (!controller.signal.aborted && !frame && (needsMetering || exposure !== target)) {
            frame = requestAnimationFrame(animate);
          }
        });
    }
    const elapsed = lastFrame ? Math.min(100, now - lastFrame) : 16;
    exposure += (target - exposure) * (1 - Math.exp(-elapsed / 350));
    if (Math.abs(target - exposure) < 0.01) exposure = target;
    const quantized = exposure === target ? target : Math.round(exposure * 50) / 50;
    if (quantized !== presented) {
      presented = quantized;
      map.setPaintProperty(lightPollutionSource, "color-relief-color", exposureRamp(presented));
      onExposure(presented);
    }
    lastFrame = exposure === target ? 0 : now;
    if (lastFrame) frame = requestAnimationFrame(animate);
  };
  const schedule = () => {
    needsMetering = true;
    if (!frame) frame = requestAnimationFrame(animate);
  };
  const sourceChanged = (event: { sourceId?: string }) => {
    if (event.sourceId === lightPollutionSource) schedule();
  };
  meter.refresh = schedule;
  map.on("sourcedata", sourceChanged);
  map.on("moveend", schedule);
  map.on("resize", schedule);
  schedule();
  return () => {
    controller.abort();
    delete meter.refresh;
    cancelAnimationFrame(frame);
    map.off("sourcedata", sourceChanged);
    map.off("moveend", schedule);
    map.off("resize", schedule);
  };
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
