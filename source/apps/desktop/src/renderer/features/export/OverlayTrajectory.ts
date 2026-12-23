import type {PointDataset} from "../../../../../../packages/data/src";
import type {NativeTrailInput} from "../../../shared/gpuOverlay";
import {exportSliceBounds, sampleReplayFrame} from "../../shared/geography";

export function sample(dataset: PointDataset, timestamp: number, speed: number, mapSpeed = 0, course = 0, heading?: number | null) {
  return sampleReplayFrame(dataset.timelineCoordinates, dataset.timelineTimestamps,
    dataset.timelineAltitudes, timestamp, speed, mapSpeed, course, heading ?? NaN);
}

export function clipPreviewTrail(dataset: PointDataset, start: number, end: number): NativeTrailInput {
  const [left, right] = exportSliceBounds(dataset.timelineTimestamps, start, end);
  const motion = dataset.processedMotion;
  const [motionLeft, motionRight] = motion ? exportSliceBounds(motion.footprintTimestamps, start, end) : [0, 0];
  return {
    timelineTimestamps: dataset.timelineTimestamps.slice(left, right),
    timelineCoordinates: dataset.timelineCoordinates.slice(left * 2, right * 2),
    processedMotion: motion && motionRight > motionLeft ? {
      timeBounds: motion.timeBounds,
      footprintTimestamps: motion.footprintTimestamps.slice(motionLeft, motionRight),
      footprintCoordinates: [],
    } : undefined,
  };
}
