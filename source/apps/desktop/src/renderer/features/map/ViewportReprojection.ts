import type {Map as GLMap} from "maplibre-gl";

// Project the flat Mercator plane into CSS pixels, retaining the perspective divide.
function mercatorToPixels(transform: GLMap["transform"]) {
  const m = transform.getProjectionDataForCustomLayer(false).mainMatrix;
  const pixelX = transform.width / 2, pixelY = transform.height / 2;
  return new DOMMatrix([
    pixelX * (m[0] + m[3]), pixelY * (m[3] - m[1]), 0, m[3],
    pixelX * (m[4] + m[7]), pixelY * (m[7] - m[5]), 0, m[7],
    0, 0, 1, 0,
    pixelX * (m[12] + m[15]), pixelY * (m[15] - m[13]), 0, m[15],
  ]);
}

export function captureViewport(transform: GLMap["transform"]) {
  return {longitude: transform.center.lng, projection: mercatorToPixels(transform).inverse()};
}

export function reprojectViewport(transform: GLMap["transform"], frame: ReturnType<typeof captureViewport>) {
  // Use the nearest wrapped world when crossing the antimeridian.
  const worldOffset = Math.round((transform.center.lng - frame.longitude) / 360);
  return mercatorToPixels(transform).translateSelf(worldOffset, 0).multiplySelf(frame.projection).toString();
}
