import type { Map as MapLibreMap } from "maplibre-gl";
import { skyObjects, twilightBands, type AstronomyMapState } from "./astronomy";

const radians = Math.PI / 180;
export function sampleAstronomyViewport(map: MapLibreMap, width: number, height: number) {
  const step = Math.max(8, Math.ceil(Math.max(width, height) / 1024), Math.ceil(Math.sqrt(width * height / 190_000)));
  const columns = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const dx = width / columns;
  const dy = height / rows;
  const stride = columns + 1;
  const vectors = new Float64Array(stride * (rows + 1) * 3);
  const mercator = new Float64Array(stride * (rows + 1) * 2);
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= columns; column++) {
      const { lng, lat } = map.unproject([column * dx, row * dy]);
      const longitude = lng * radians;
      const latitude = lat * radians;
      const index = (row * stride + column) * 3;
      vectors[index] = Math.cos(latitude) * Math.cos(longitude);
      vectors[index + 1] = Math.cos(latitude) * Math.sin(longitude);
      vectors[index + 2] = Math.sin(latitude);
      const cell = (row * stride + column) * 2;
      const projectedLatitude = Math.max(-85.05112878, Math.min(85.05112878, lat)) * radians;
      mercator[cell] = (lng + 180) / 360;
      mercator[cell + 1] = (1 - Math.asinh(Math.tan(projectedLatitude)) / Math.PI) / 2;
    }
  }
  return { columns, rows, vectors, mercator };
}

export const twilightThresholds = Float64Array.from(twilightBands.slice(0, -1), band => Math.sin(band.minAltitude * radians));

export function projectWaterRings(map: MapLibreMap, sources: ReadonlySet<string>) {
  const rings: Float64Array[] = [];
  const bounds = map.getBounds();
  for (const source of sources) {
    for (const { geometry } of map.querySourceFeatures(source, { sourceLayer: "water" })) {
      const polygons = geometry.type === "Polygon" ? [geometry.coordinates]
        : geometry.type === "MultiPolygon" ? geometry.coordinates : [];
      for (const polygon of polygons) {
        let west = Infinity;
        let east = -Infinity;
        for (const [longitude] of polygon[0] ?? []) {
          west = Math.min(west, longitude);
          east = Math.max(east, longitude);
        }
        for (let wrap = Math.ceil((bounds.getWest() - east) / 360); wrap <= Math.floor((bounds.getEast() - west) / 360); wrap++) {
          for (const ring of polygon) {
            if (ring.length < 3) continue;
            const projected = new Float64Array(ring.length * 2);
            ring.forEach(([longitude, latitude], index) => {
              const { x, y } = map.project([longitude + wrap * 360, latitude]);
              projected[index * 2] = x;
              projected[index * 2 + 1] = y;
            });
            rings.push(projected);
          }
        }
      }
    }
  }
  return rings;
}

export function projectAstronomyDirections(map: MapLibreMap, state: AstronomyMapState, viewport: HTMLElement | null) {
  const { point, directions, events } = state;
  if (!point || !directions) return;
  const [longitude, latitude] = point;
  const wrappedLongitude = longitude + 360 * Math.round((map.getCenter().lng - longitude) / 360);
  const origin = map.project([wrappedLongitude, latitude]);
  const mapRect = map.getContainer().getBoundingClientRect();
  const visible = viewport?.getBoundingClientRect() ?? mapRect;
  const left = visible.left - mapRect.left;
  const right = visible.right - mapRect.left;
  const top = visible.top - mapRect.top;
  const bottom = visible.bottom - mapRect.top;
  if (origin.x < left || origin.x > right || origin.y < top || origin.y > bottom) return;

  // Project a short local tangent so compass rays follow the map's bearing and pitch.
  const step = Math.min(0.01, 2 ** -map.getZoom());
  const northStep = latitude > 84.9 ? -step : step;
  const north = map.project([wrappedLongitude, latitude + northStep]).sub(origin).mult(step / northStep);
  const east = map.project([wrappedLongitude + step / Math.cos(latitude * radians), latitude]).sub(origin);

  const rays: { x: number; y: number; color: string; opacity: number }[] = [];
  const ray = (azimuth: number, color: string, opacity: number) => {
    const angle = azimuth * radians;
    const dx = Math.sin(angle) * east.x + Math.cos(angle) * north.x;
    const dy = Math.sin(angle) * east.y + Math.cos(angle) * north.y;
    if (!(Math.hypot(dx, dy) > 0)) return;
    const xLimit = dx === 0 ? Infinity : ((dx > 0 ? right : left) - origin.x) / dx;
    const yLimit = dy === 0 ? Infinity : ((dy > 0 ? bottom : top) - origin.y) / dy;
    const limit = Math.min(xLimit, yLimit);
    if (Number.isFinite(limit)) rays.push({ x: origin.x + dx * limit, y: origin.y + dy * limit, color, opacity });
  };

  for (const { color, value } of events) {
    if (value) ray(value.azimuth, color, .82);
  }
  for (const { id, color } of skyObjects) ray(directions[id].azimuth, color, 1);
  return { origin, rays };
}
