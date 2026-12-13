import type { OrientationSample } from "../../../../packages/media/src/types";

export function orientationHeadingColumns(samples: readonly OrientationSample[]) {
  const rows = samples.flatMap(({timeSeconds, quaternion: [w, x, y, z]}) => {
    const length = Math.hypot(w, x, y, z);
    if (!Number.isFinite(timeSeconds) || !Number.isFinite(length) || length <= 1e-8) return [];
    const yaw = Math.atan2(2 * (w * z + x * y), length * length - 2 * (y * y + z * z));
    return [{time: timeSeconds * 1000, heading: (yaw * 180 / Math.PI + 360) % 360}];
  }).sort((a, b) => a.time - b.time);
  return {
    times: Float64Array.from(rows, row => row.time),
    headings: Float64Array.from(rows, row => row.heading),
  };
}
