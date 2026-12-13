import type { Position } from "geojson";
import { worldPoint } from "./elevationRange";
import { BUILDING_RASTER_SIZE, type BuildingFootprint, type BuildingTile, type BuildingRasterJob, type BuildingRasterReply } from "./buildingRasterData";
import { BUILDING_MIN_ZOOM } from "../../../shared/basemapStyle";

interface Shape {
  rings: Array<Array<{x: number; y: number}>>;
  west: number; east: number; north: number; south: number;
  height: number;
  area: number;
}

const indexWidth = 2 ** BUILDING_MIN_ZOOM;

function prepare(features: readonly BuildingFootprint[]) {
  const index = new Map<number, Shape[]>();
  for (const {geometry, properties} of features) {
    const levels = Number(properties?.levels ?? properties?.["building:levels"] ?? 1);
    const metres = Number(properties?.height ?? properties?.render_height ?? 3 * levels);
    const height = Math.min(65535, Math.round(Math.max(3, Number.isFinite(metres) ? metres : 3) * 10));
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
    for (const polygon of polygons) {
      if (!polygon[0]?.length) continue;
      const origin = worldPoint(polygon[0][0][0], polygon[0][0][1]).x;
      const shape: Shape = {rings: [], west: Infinity, east: -Infinity, north: Infinity, south: -Infinity, height, area: 0};
      for (const ring of polygon) {
        if (ring.length < 3) continue;
        const points = ring.map(([lng, lat]: Position) => {
          const point = worldPoint(lng, lat);
          point.x += Math.round(origin - point.x);
          shape.west = Math.min(shape.west, point.x);
          shape.east = Math.max(shape.east, point.x);
          shape.north = Math.min(shape.north, point.y);
          shape.south = Math.max(shape.south, point.y);
          return point;
        });
        const start = points[0];
        let twiceArea = 0;
        for (let i = 1; i + 1 < points.length; i++) {
          const a = points[i], b = points[i + 1];
          twiceArea += (a.x - start.x) * (b.y - start.y) - (b.x - start.x) * (a.y - start.y);
        }
        shape.area += (shape.rings.length ? -1 : 1) * Math.abs(twiceArea) / 2;
        shape.rings.push(points);
      }
      if (shape.area <= 0) continue;
      const left = Math.floor(shape.west * indexWidth), right = Math.ceil(shape.east * indexWidth);
      const top = Math.max(0, Math.floor(shape.north * indexWidth));
      const bottom = Math.min(indexWidth, Math.ceil(shape.south * indexWidth));
      for (let row = top; row < bottom; row++) {
        for (let column = left; column < right; column++) {
          const wrapped = ((column % indexWidth) + indexWidth) % indexWidth;
          const key = row * indexWidth + wrapped;
          const bucket = index.get(key);
          if (bucket) bucket.push(shape);
          else index.set(key, [shape]);
        }
      }
    }
  }
  return index;
}

const size = BUILDING_RASTER_SIZE;
const samples = size * 2;

// Supersample polygon coverage, retaining the tallest building for each
// sample. Heights and coverage are reduced separately to keep narrow towers.
function bake(shapes: readonly Shape[], {z, x, y}: BuildingTile) {
  const side = 2 ** z;
  const west = x / side, east = (x + 1) / side;
  const north = y / side, south = (y + 1) / side;
  let heights: Uint16Array | undefined;
  let small: {height: Uint16Array; area: Float32Array} | undefined;
  for (const shape of shapes) {
    if (shape.south <= north || shape.north >= south) continue;
    const wrap = Math.round((west + east - shape.west - shape.east) / 2);
    if (shape.east + wrap <= west || shape.west + wrap >= east) continue;
    const width = (shape.east - shape.west) * side * size;
    const height = (shape.south - shape.north) * side * size;
    if (width < .5 && height < .5) {
      // A footprint smaller than the sample grid can fall between all of its
      // samples. Accumulate its fractional area in the texels it touches.
      small ??= {height: new Uint16Array(size * size), area: new Float32Array(size * size)};
      const left = ((shape.west + wrap) * side - x) * size, top = (shape.north * side - y) * size;
      const right = left + width, bottom = top + height;
      const density = Math.min(1, shape.area * (side * size) ** 2 / (width * height));
      for (let row = Math.max(0, Math.floor(top)); row < Math.min(size, Math.ceil(bottom)); row++) {
        for (let column = Math.max(0, Math.floor(left)); column < Math.min(size, Math.ceil(right)); column++) {
          const area = (Math.min(right, column + 1) - Math.max(left, column)) *
            (Math.min(bottom, row + 1) - Math.max(top, row)) * density;
          const i = row * size + column;
          small.height[i] = Math.max(small.height[i], shape.height);
          small.area[i] += area;
        }
      }
      continue;
    }
    heights ??= new Uint16Array(samples * samples);
    const rowStart = Math.max(0, Math.ceil((shape.north * side - y) * samples - .5));
    const rowEnd = Math.min(samples, Math.ceil((shape.south * side - y) * samples - .5));
    const intersections: number[] = [];
    for (let row = rowStart; row < rowEnd; row++) {
      const scanY = (y + (row + .5) / samples) / side;
      intersections.length = 0;
      for (const ring of shape.rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          const a = ring[j], b = ring[i];
          if ((a.y > scanY) === (b.y > scanY)) continue;
          intersections.push(a.x + (scanY - a.y) * (b.x - a.x) / (b.y - a.y));
        }
      }
      intersections.sort((a, b) => a - b);
      const sampleColumn = (worldX: number) => Math.ceil(((worldX + wrap) * side - x) * samples - .5);
      for (let i = 0; i + 1 < intersections.length; i += 2) {
        const start = Math.max(0, sampleColumn(intersections[i]));
        const end = Math.min(samples, sampleColumn(intersections[i + 1]));
        for (let column = start; column < end; column++) {
          const index = row * samples + column;
          heights[index] = Math.max(heights[index], shape.height);
        }
      }
    }
  }
  if (!heights && !small) return null;
  const pixels = new Uint8Array(size * size * 4);
  let nonempty = false;
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      const sample = (row * samples + column) * 2;
      const a = heights?.[sample] ?? 0, b = heights?.[sample + 1] ?? 0;
      const c = heights?.[sample + samples] ?? 0, d = heights?.[sample + samples + 1] ?? 0;
      const texel = row * size + column;
      const height = Math.max(a, b, c, d, small?.height[texel] ?? 0);
      if (!height) continue;
      nonempty = true;
      const offset = texel * 4;
      pixels[offset] = height >>> 8;
      pixels[offset + 1] = height & 255;
      const coverage = (Number(a > 0) + Number(b > 0) + Number(c > 0) + Number(d > 0)) / 4 + (small?.area[texel] ?? 0);
      pixels[offset + 2] = Math.max(1, Math.round(255 * Math.min(1, coverage)));
    }
  }
  return nonempty ? pixels : null;
}

let index = new Map<number, Shape[]>();
self.addEventListener("message", ({data}: MessageEvent<BuildingRasterJob>) => {
  if (data.features) index = prepare(data.features);
  const tiles = data.tiles.map(tile => {
    const shift = tile.z - BUILDING_MIN_ZOOM;
    const key = (tile.y >> shift) * indexWidth + (tile.x >> shift);
    return {tile, pixels: bake(index.get(key) ?? [], tile)};
  });
  const transfer = tiles.flatMap(({pixels}) => pixels ? [pixels.buffer] : []);
  self.postMessage({revision: data.revision, tiles} satisfies BuildingRasterReply, {transfer});
});
