import { calibratedHeading, headingAnchors, nearestHeadingSample } from "../../shared/geography";
import { sortedBound } from "../../shared/sortedBounds";
import type { PointDataset } from "../../../../../../packages/data/src";

// Keep map trajectory sampling independent of the output video frame grid.
export const MAP_TRAJECTORY_HZ = 30;

export function nearestAbsoluteHeading(times: ArrayLike<number>, headings: ArrayLike<number> | undefined, time: number) {
  if (!headings || !times.length || headings.length !== times.length) return null;
  const right = Math.min(sortedBound(times, time), times.length - 1), left = Math.max(0, right - 1);
  const heading = nearestHeadingSample(time, times[left], headings[left], times[right], headings[right]);
  return Number.isFinite(heading) ? heading : null;
}

export function mediaHeadingAnchors(dataset: Pick<PointDataset, "footprintTimestamps" | "footprintCoordinates">, times: Float64Array, headings: Float64Array, start: number) {
  return headingAnchors(dataset.footprintTimestamps, dataset.footprintCoordinates, times, headings, start);
}

export function calibrateMediaHeading(dataset: PointDataset, times: Float64Array, headings: Float64Array, start: number) {
  const anchors = mediaHeadingAnchors(dataset, times, headings, start);
  const anchorTimes = anchors.map(anchor => anchor.time);
  return (time: number) => {
    const yaw = nearestAbsoluteHeading(times, headings, time);
    if (yaw === null || !anchors.length) return null;
    const right = Math.min(sortedBound(anchorTimes, time), anchors.length - 1);
    const a = anchors[Math.max(0, right - 1)], b = anchors[right];
    return calibratedHeading(time, yaw, a.time, a.offset, b.time, b.offset);
  };
}
