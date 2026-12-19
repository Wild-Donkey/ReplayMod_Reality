import type {PointDataset} from "../../../../../../packages/data/src";
import {normalizeLongitudeDelta} from "../../shared/geography";
import {sortedBound} from "../../shared/sortedBounds";
import {TrajectoryBuffer} from "../../render-engine/buffers/TrajectoryBuffer";
import {HEADING_HALF_WINDOW_MS, minimapHeading} from "./MinimapHeading";
import {MINIMAP_TRAIL_MILLISECONDS} from "./MinimapTrail";

export const sample = (dataset: PointDataset, timestamp: number, speed = NaN) => {
  const trajectory = TrajectoryBuffer.fromPointDataset(dataset);
  const shared = trajectory.sample(timestamp);
  if (dataset.timelineTimestamps.length === 1) {
    return {
      longitude: dataset.timelineCoordinates[0],
      latitude: dataset.timelineCoordinates[1],
      speed: 0,
      altitude: dataset.timelineAltitudes[0],
      grade: Number.NaN,
      bearing: 0,
      course: 0,
    };
  }
  const index = Math.min(
    Math.max(sortedBound(dataset.timelineTimestamps, timestamp), 1),
    dataset.timelineTimestamps.length - 1,
  );
  const before = index - 1;
  const t0 = dataset.timelineTimestamps[before];
  const t1 = dataset.timelineTimestamps[index];
  const ratio = Math.min(Math.max((timestamp - t0) / Math.max(t1 - t0, 1), 0), 1);
  const lon0 = dataset.timelineCoordinates[before * 2];
  const lat0 = dataset.timelineCoordinates[before * 2 + 1];
  const lon1 = dataset.timelineCoordinates[index * 2];
  const lat1 = dataset.timelineCoordinates[index * 2 + 1];
  const latitudeRadians = ((lat0 + lat1) / 2) * Math.PI / 180;
  const dx = normalizeLongitudeDelta(lon1, lon0) * 111_320 * Math.cos(latitudeRadians);
  const dy = (lat1 - lat0) * 110_540;
  const seconds = Math.max((t1 - t0) / 1000, 0.001);
  const altitude0 = dataset.timelineAltitudes[before];
  const altitude1 = dataset.timelineAltitudes[index];
  const hasAltitude = Number.isFinite(altitude0) && Number.isFinite(altitude1);
  const altitude = hasAltitude ? altitude0 + (altitude1 - altitude0) * ratio : Number.NaN;
  return {
    longitude: shared?.position[0] ?? lon0,
    latitude: shared?.position[1] ?? lat0,
    speed: Number.isFinite(speed) ? speed : Math.hypot(dx, dy) / seconds * 3.6,
    altitude,
    grade: hasAltitude && Math.hypot(dx, dy) > Math.min(1, seconds) ? (altitude1 - altitude0) / Math.hypot(dx, dy) * 100 : Number.NaN,
    bearing: 0,
    course: 0,
  };
};

export function sampleCourse(dataset: PointDataset, timestamp: number) {
  const trajectory = TrajectoryBuffer.fromPointDataset(dataset);
  if (trajectory.length < 2) return 0;
  const index = Math.min(Math.max(sortedBound(dataset.timelineTimestamps, timestamp), 1), trajectory.length - 1);
  const before = index - 1;
  const headingBounds: [number, number] = [dataset.timelineTimestamps[0], dataset.timelineTimestamps.at(-1)!];
  const processed = dataset.processedMotion;
  if (processed && timestamp >= processed.timeBounds[0] && timestamp <= processed.timeBounds[1]) {
    headingBounds[0] = Math.max(processed.timeBounds[0], processed.footprintTimestamps[0]);
    headingBounds[1] = Math.min(processed.timeBounds[1], processed.footprintTimestamps.at(-1)!);
  }
  for (let i = before; i > 0 && timestamp - dataset.timelineTimestamps[i] < HEADING_HALF_WINDOW_MS; i--) {
    if (dataset.timelineTimestamps[i] - dataset.timelineTimestamps[i - 1] > 10_000) {
      headingBounds[0] = Math.max(headingBounds[0], dataset.timelineTimestamps[i]);
      break;
    }
  }
  for (let i = index; i + 1 < trajectory.length && dataset.timelineTimestamps[i] - timestamp < HEADING_HALF_WINDOW_MS; i++) {
    if (dataset.timelineTimestamps[i + 1] - dataset.timelineTimestamps[i] > 10_000) {
      headingBounds[1] = Math.min(headingBounds[1], dataset.timelineTimestamps[i]);
      break;
    }
  }
  return minimapHeading(trajectory, timestamp, headingBounds, trajectory.sample(timestamp)?.heading ?? 0);
}

export function sampleTrail(dataset: PointDataset, timestamp: number, value: ReturnType<typeof sample>) {
  let trailStart = Math.max(dataset.timelineTimestamps[0] ?? timestamp, timestamp - MINIMAP_TRAIL_MILLISECONDS);
  const processed = dataset.processedMotion;
  if (processed && timestamp >= processed.timeBounds[0] && timestamp <= processed.timeBounds[1]) {
    const times = processed.footprintTimestamps;
    let index = sortedBound(times, timestamp);
    if (times[index] !== timestamp) index--;
    while (index > 0 && times[index] > trailStart && times[index] - times[index - 1] <= 10_000) index--;
    trailStart = Math.max(trailStart, processed.timeBounds[0], times[Math.max(0, index)]);
  }
  const first = Math.max(0, sortedBound(dataset.timelineTimestamps, trailStart));
  const last = Math.min(dataset.timelineTimestamps.length, sortedBound(dataset.timelineTimestamps, timestamp));
  // Interpolate both ends so the tail advances continuously, including
  // between sparse GPS samples. Never include points ahead of the pointer.
  const position = TrajectoryBuffer.fromPointDataset(dataset).sample(trailStart)?.position;
  const trail = [{
    longitude: position?.[0] ?? dataset.timelineCoordinates[0],
    latitude: position?.[1] ?? dataset.timelineCoordinates[1],
    time: trailStart,
  }];
  const step = Math.max(1, Math.ceil((last - first) / 500));
  for (let index = first; index < last; index += step) {
    if (dataset.timelineTimestamps[index] <= trailStart) continue;
    trail.push({longitude: dataset.timelineCoordinates[index * 2],
      latitude: dataset.timelineCoordinates[index * 2 + 1], time: dataset.timelineTimestamps[index]});
  }
  trail.push({longitude: value.longitude, latitude: value.latitude, time: timestamp});
  return trail;
}

export function clipOverlayDataset(dataset: PointDataset, start: number, end: number, retainGps = false): PointDataset {
  const interval = (times: PointDataset["timelineTimestamps"]) => [
    Math.max(0, sortedBound(times, start) - 1), Math.min(times.length, sortedBound(times, end) + 1),
  ] as const;
  const [left, right] = interval(dataset.timelineTimestamps);
  const [footLeft, footRight] = retainGps ? interval(dataset.footprintTimestamps) : [0, 0];
  const motion = dataset.processedMotion;
  const [motionLeft, motionRight] = motion ? interval(motion.footprintTimestamps) : [0, 0];
  return {
    ...dataset,
    timelineTimestamps: dataset.timelineTimestamps.slice(left, right),
    timelineCoordinates: dataset.timelineCoordinates.slice(left * 2, right * 2),
    timelineAltitudes: dataset.timelineAltitudes.slice(left, right),
    footprintTimestamps: retainGps ? dataset.footprintTimestamps.slice(footLeft, footRight) : [],
    footprintCoordinates: retainGps ? dataset.footprintCoordinates.slice(footLeft * 2, footRight * 2) : [],
    photoTimestamps: [],
    photoCoordinates: [],
    processedMotion: motion && (retainGps || motionRight > motionLeft) ? {
      timeBounds: motion.timeBounds,
      footprintTimestamps: motion.footprintTimestamps.slice(motionLeft, motionRight),
      footprintCoordinates: retainGps ? motion.footprintCoordinates.slice(motionLeft * 2, motionRight * 2) : [],
    } : undefined,
  };
}
