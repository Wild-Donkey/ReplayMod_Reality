import { haversineMetres, normalizeLongitudeDelta } from "../../shared/geography";
import { sortedBound } from "../../shared/sortedBounds";
import type { PointDataset } from "../../../../../../packages/data/src";
import { directionBearing } from "../../shared/trajectoryDirection";

// Keep map trajectory sampling independent of the output video frame grid.
export const MAP_TRAJECTORY_HZ = 30;

// A course-track carries positions and a separate coverage column. Keep the
// prefix so starting an export during a long stop retains the arrival angle.
// Only raw observation times can reveal outages bridged by the spline.
export function mapCourseTrack(dataset: PointDataset, start: number, end: number): PointDataset {
  const times = dataset.timelineTimestamps;
  const right = Math.min(times.length, sortedBound(times, end) + 1);
  const limit = 2_000_000; // native trail protocol limit per column
  const left = Math.max(0, right - limit);
  const fixes = dataset.footprintTimestamps;
  const lastFix = Math.min(fixes.length, sortedBound(fixes, times[right - 1] ?? end) + 1);
  const firstFix = Math.max(0, lastFix - limit, sortedBound(fixes, times[left] ?? end) - 1);
  // DJI calibration retains the original one-minute context on both sides.
  const from = Math.max(0, sortedBound(fixes, start - 61_000) - 1);
  const to = Math.min(fixes.length, sortedBound(fixes, end + 61_000) + 1);
  return {
    ...dataset, pointCount: right - left, footprintPointCount: to - from, photoPointCount: 0,
    footprintTimestamps: fixes.slice(from, to),
    footprintCoordinates: dataset.footprintCoordinates.slice(2 * from, 2 * to),
    timelineTimestamps: times.slice(left, right),
    timelineCoordinates: dataset.timelineCoordinates.slice(left * 2, right * 2),
    timelineAltitudes: [], photoCoordinates: [], photoTimestamps: [],
    // nativeTrailChunks serializes only these timestamps and bounds after the
    // positions. The camera/trail dataset keeps its own fitted motion samples.
    processedMotion: {
      footprintTimestamps: fixes.slice(firstFix, lastFix), footprintCoordinates: [], timeBounds: dataset.timeBounds,
    },
  };
}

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
