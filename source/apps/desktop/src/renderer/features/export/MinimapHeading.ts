import { haversineMetres, normalizeLongitudeDelta } from "../../shared/geography";
import { sortedBound } from "../../shared/sortedBounds";
import type { PointDataset, TimeBounds } from "../../../../../../packages/data/src";
import type { TrajectoryBuffer } from "../../render-engine/buffers/TrajectoryBuffer";
import { directionBearing } from "../../shared/trajectoryDirection";

export const HEADING_HALF_WINDOW_MS = 1_500;

export function nearestAbsoluteHeading(times: ArrayLike<number>, headings: ArrayLike<number> | undefined, time: number) {
  if (!headings || !times.length || headings.length !== times.length) return null;
  const right = Math.min(sortedBound(times, time), times.length - 1), left = Math.max(0, right - 1);
  for (const index of Math.abs(times[left] - time) <= Math.abs(times[right] - time) ? [left,right] : [right,left]) {
    if (Math.abs(times[index] - time) <= 250 && Number.isFinite(headings[index])) return headings[index];
  }
  return null;
}

export function mediaHeadingAnchors(dataset: PointDataset, times: Float64Array, headings: Float64Array, start: number) {
  const gps = dataset.footprintTimestamps;
  const coords = dataset.footprintCoordinates;
  const bins = new Map<number, {x: number; y: number; time: number; count: number}>();
  for (let i = Math.max(1, sortedBound(gps, start)); i < gps.length && gps[i - 1] <= start + times[times.length - 1]; i++) {
    const duration = gps[i] - gps[i - 1];
    if (duration <= 0 || duration > 30_000) continue;
    const from = [coords[2 * i - 2], coords[2 * i - 1]] as const;
    const to = [coords[2 * i], coords[2 * i + 1]] as const;
    if (haversineMetres(from, to) < duration * .002) continue;
    const time = (gps[i] + gps[i - 1]) / 2 - start;
    const yaw = nearestAbsoluteHeading(times, headings, time);
    if (yaw === null) continue;
    const angle = (directionBearing(from, to) - yaw) * Math.PI / 180;
    const key = Math.floor(time / 60_000);
    const bin = bins.get(key) ?? {x: 0, y: 0, time: 0, count: 0};
    bin.x += Math.cos(angle);
    bin.y += Math.sin(angle);
    bin.time += time;
    bin.count++;
    bins.set(key, bin);
  }
  const anchors: {time: number; offset: number}[] = [];
  for (const {x, y, time, count} of bins.values()) {
    if (count < 3 || Math.hypot(x, y) < .8 * count) continue;
    const angle = Math.atan2(y, x) * 180 / Math.PI;
    const previous = anchors.at(-1)?.offset ?? angle;
    anchors.push({time: time / count, offset: previous + normalizeLongitudeDelta(angle, previous)});
  }
  return anchors;
}

export function calibrateMediaHeading(dataset: PointDataset, times: Float64Array, headings: Float64Array, start: number) {
  const anchors = mediaHeadingAnchors(dataset, times, headings, start);
  const anchorTimes = anchors.map(anchor => anchor.time);
  return (time: number) => {
    const yaw = nearestAbsoluteHeading(times, headings, time);
    if (yaw === null || !anchors.length) return null;
    const right = Math.min(sortedBound(anchorTimes, time), anchors.length - 1);
    const a = anchors[Math.max(0, right - 1)], b = anchors[right];
    const fraction = a === b ? 0 : Math.max(0, Math.min(1, (time - a.time) / (b.time - a.time)));
    return ((yaw + a.offset + fraction * (b.offset - a.offset)) % 360 + 360) % 360;
  };
}

export function minimapHeading(trajectory: TrajectoryBuffer, time: number, bounds: TimeBounds, fallback: number) {
  const before = trajectory.sample(Math.max(bounds[0], time - HEADING_HALF_WINDOW_MS));
  const after = trajectory.sample(Math.min(bounds[1], time + HEADING_HALF_WINDOW_MS));
  if (!before || !after) return fallback;
  const [west, south] = before.position;
  const [east, north] = after.position;
  const longitudeDelta = normalizeLongitudeDelta(east, west);
  // At a stop, a sub-metre displacement is not enough to infer a new heading.
  const displacement = Math.hypot(longitudeDelta * Math.cos((north + south) * Math.PI / 360), north - south) * 111_195;
  return displacement >= .3 ? directionBearing(before.position, after.position) : fallback;
}
