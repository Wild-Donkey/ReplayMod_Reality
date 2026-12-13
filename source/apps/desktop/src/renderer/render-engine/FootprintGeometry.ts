export const FOOTPRINT_BREAK_DURATION = 5 * 60 * 1000;
export type FootprintPath = [number, number][];

export function footprintPathsInView(paths: readonly (readonly (readonly [number, number])[])[],
  west: number, east: number, south: number, north: number): FootprintPath[] | undefined {
  const span = (east < west ? east + 360 : east) - west;
  const center = west + span / 2;
  const halfWidth = span * .7;
  const latitudeMargin = (north - south) * .2;
  const result: FootprintPath[] = [];
  let count = 0;
  for (const path of paths) {
    let visible: FootprintPath | undefined;
    let previousShift: number | undefined;
    for (let index = 1; index < path.length; index++) {
      const [left, lower] = path[index - 1];
      const [right, upper] = path[index];
      const shift = 360 * Math.round((center - (left + right) / 2) / 360);
      if (Math.max(lower, upper) < south - latitudeMargin || Math.min(lower, upper) > north + latitudeMargin ||
          (halfWidth < 180 && (Math.max(left, right) + shift < center - halfWidth || Math.min(left, right) + shift > center + halfWidth))) {
        visible = undefined;
        continue;
      }
      if (!visible || shift !== previousShift) {
        visible = [[left + shift, lower]];
        result.push(visible);
        count++;
      }
      visible.push([right + shift, upper]);
      previousShift = shift;
      if (++count > 80000) return undefined;
    }
  }
  return result;
}

// Backend-independent geometry contract: recording gaps split paths, and a
// single symmetric smoothing pass never moves their endpoints.
export function compileFootprintPaths(
  coordinates: ArrayLike<number>,
  timestamps: ArrayLike<number>,
): FootprintPath[] {
  const paths: FootprintPath[] = [];
  let path: FootprintPath = [];
  const flush = () => { if (path.length > 1) paths.push(path); path = []; };
  const count = Math.min(timestamps.length, Math.floor(coordinates.length / 2));
  for (let i = 0; i < count; i++) {
    let longitude = coordinates[i * 2];
    const latitude = coordinates[i * 2 + 1];
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude) || !Number.isFinite(timestamps[i])) { flush(); continue; }
    const gap = i ? timestamps[i] - timestamps[i - 1] : 0;
    if (gap > FOOTPRINT_BREAK_DURATION || gap < 0) flush();
    if (path.length) {
      const previous = path[path.length - 1][0];
      longitude = previous + ((longitude - previous + 540) % 360 + 360) % 360 - 180;
    }
    path.push([longitude, latitude]);
  }
  flush();
  return paths.map(points => points.map((point, index) => {
    if (!index || index === points.length - 1) return point;
    return [
      points[index - 1][0] * 0.25 + point[0] * 0.5 + points[index + 1][0] * 0.25,
      points[index - 1][1] * 0.25 + point[1] * 0.5 + points[index + 1][1] * 0.25,
    ];
  }));
}
