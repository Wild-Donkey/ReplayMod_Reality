export interface PhotoPoints {
  readonly length: number;
  readonly attributes: {readonly getPosition: {readonly value: Float64Array; readonly size: 2}};
}

const cache = new WeakMap<ArrayLike<number>, PhotoPoints>();
export function replayPhotoPoints(coordinates: ArrayLike<number>) {
  const cached = cache.get(coordinates);
  if (cached) return cached;
  const length = Math.floor(coordinates.length / 2);
  const data: PhotoPoints = {length, attributes: {getPosition: {value: coordinates instanceof Float64Array ? coordinates : Float64Array.from(coordinates), size: 2}}};
  cache.set(coordinates, data);
  return data;
}
