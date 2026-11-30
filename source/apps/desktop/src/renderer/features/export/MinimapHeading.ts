import type { TimeBounds } from "../../../../../../packages/data/src";
import type { TrajectoryBuffer } from "../../render-engine/buffers/TrajectoryBuffer";
import { directionBearing } from "../../shared/trajectoryDirection";

export const HEADING_HALF_WINDOW_MS = 1_500;

export function nearestAbsoluteHeading(times: ArrayLike<number>, headings: ArrayLike<number> | undefined, time: number) {
  if (!headings || !times.length || headings.length !== times.length) return null;
  let low = 0, high = times.length;
  while (low < high) { const middle = (low + high) >>> 1; if (times[middle] < time) low = middle + 1; else high = middle; }
  const right = Math.min(low, times.length - 1), left = Math.max(0, right - 1);
  for (const index of Math.abs(times[left] - time) <= Math.abs(times[right] - time) ? [left,right] : [right,left]) {
    if (Math.abs(times[index] - time) <= 250 && Number.isFinite(headings[index])) return headings[index];
  }
  return null;
}

export function minimapHeading(trajectory: TrajectoryBuffer, time: number, bounds: TimeBounds, fallback: number) {
  const before = trajectory.sample(Math.max(bounds[0], time - HEADING_HALF_WINDOW_MS));
  const after = trajectory.sample(Math.min(bounds[1], time + HEADING_HALF_WINDOW_MS));
  if (!before || !after) return fallback;
  const [west, south] = before.position;
  const [east, north] = after.position;
  const longitudeDelta = ((east - west + 540) % 360) - 180;
  // At a stop, a sub-metre displacement is not enough to infer a new heading.
  const displacement = Math.hypot(longitudeDelta * Math.cos((north + south) * Math.PI / 360), north - south) * 111_195;
  return displacement >= .3 ? directionBearing(before.position, after.position) : fallback;
}
