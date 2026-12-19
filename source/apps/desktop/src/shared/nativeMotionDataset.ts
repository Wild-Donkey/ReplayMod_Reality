import type { PointDataset } from "../../../../packages/data/src";
import type { NativeMotionDisplay } from "./trajectoryColumns";

export function nativeMotionDataset(raw: PointDataset, result: NativeMotionDisplay): PointDataset {
  const { timeline, processed } = result.display;
  return {
    ...raw,
    nativeDatasetId: result.nativeDatasetId,
    timelineCoordinates: timeline.coordinates,
    timelineTimestamps: timeline.timestamps,
    timelineAltitudes: timeline.altitudes,
    processedMotion: {
      footprintTimestamps: processed.timestamps,
      footprintCoordinates: processed.coordinates,
      headings: processed.altitudes,
      timeBounds: [result.videoStartSeconds * 1000, result.videoEndSeconds * 1000],
    },
  };
}
