import type {PointDataset} from "../../../../../../packages/data/src";
import {exportSliceBounds, minimapTrailPoints, sampleInstruments} from "../../shared/geography";
import {sortedBound} from "../../shared/sortedBounds";
import {TrajectoryBuffer} from "../../render-engine/buffers/TrajectoryBuffer";

export const sample = (dataset: PointDataset, timestamp: number, speed = NaN, mapSpeed = 0) => {
  const trajectory = TrajectoryBuffer.fromPointDataset(dataset);
  const shared = trajectory.sample(timestamp);
  if (dataset.timelineTimestamps.length === 1) {
    return {
      longitude: dataset.timelineCoordinates[0],
      latitude: dataset.timelineCoordinates[1],
      speed: 0,
      mapSpeed: 0,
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
  const instruments = sampleInstruments(dataset.timelineCoordinates, dataset.timelineTimestamps,
    dataset.timelineAltitudes, before, index, timestamp, speed);
  return {
    longitude: shared?.position[0] ?? dataset.timelineCoordinates[before * 2],
    latitude: shared?.position[1] ?? dataset.timelineCoordinates[before * 2 + 1],
    ...instruments,
    mapSpeed,
    bearing: 0,
    course: 0,
  };
};

export function sampleTrail(dataset: PointDataset, timestamp: number, value: ReturnType<typeof sample>) {
  return minimapTrailPoints(dataset, timestamp, value.longitude, value.latitude)
    .map(({x, y, time}) => ({longitude: x, latitude: y, time}));
}

export function clipOverlayDataset(dataset: PointDataset, start: number, end: number, retainGps = false): PointDataset {
  const [left, right] = exportSliceBounds(dataset.timelineTimestamps, start, end);
  const [footLeft, footRight] = retainGps ? exportSliceBounds(dataset.footprintTimestamps, start, end) : [0, 0];
  const motion = dataset.processedMotion;
  const [motionLeft, motionRight] = motion ? exportSliceBounds(motion.footprintTimestamps, start, end) : [0, 0];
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
