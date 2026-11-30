import type { PointDataset } from "../../../../../../packages/data/src";
import type { AppliedMotionResult } from "../../../shared/mediaAlignment";
import { packMotionGpsResult } from "../../../shared/motionGpsWire";

const column = (values: readonly number[] | Float64Array) => values instanceof Float64Array ? values : Float64Array.from(values);

export async function motionInputPoints(dataset: PointDataset, start: number, duration: number) {
  const desktop = window.replaymod;
  if (!desktop) throw new Error("轨迹处理需要桌面应用");
  const times = dataset.footprintTimestamps;
  const range = await desktop.processTrajectoryColumns(dataset.nativeDatasetId === undefined
    ? {kind: "select", timestamps: column(times), start, duration}
    : {kind: "select", datasetId: dataset.nativeDatasetId, start, duration});
  if (!Array.isArray(range)) throw new Error("原生轨迹输入范围无效");
  const [first, last] = range;
  return Array.from({length: last - first}, (_, index) => ({
    timeSeconds: times[first + index] / 1000,
    longitude: dataset.footprintCoordinates[(first + index) * 2],
    latitude: dataset.footprintCoordinates[(first + index) * 2 + 1],
  }));
}

/** Source arrays, source identity and source selection remain available. */
export async function withProcessedTrajectory(raw: PointDataset, result: AppliedMotionResult): Promise<PointDataset> {
  if ("nativeDatasetId" in result) return {
    ...raw, nativeDatasetId: result.nativeDatasetId,
    timelineCoordinates: result.display.timeline.coordinates, timelineTimestamps: result.display.timeline.timestamps,
    timelineAltitudes: result.display.timeline.altitudes, processedMotion: {
      footprintTimestamps: result.display.processed.timestamps, footprintCoordinates: result.display.processed.coordinates,
      headings: result.display.processed.altitudes, timeBounds: [result.videoStartSeconds * 1000, result.videoEndSeconds * 1000],
    },
  };
  if (result.points.length < 2) return raw;
  const desktop = window.replaymod;
  if (!desktop) throw new Error("轨迹处理需要桌面应用");
  const columns = await desktop.processTrajectoryColumns({kind: "merge", raw: {
    timestamps: column(raw.timelineTimestamps), coordinates: column(raw.timelineCoordinates),
    altitudes: column(raw.timelineAltitudes),
  }, result: packMotionGpsResult(result)});
  if (Array.isArray(columns)) throw new Error("原生轨迹列无效");
  return {
    ...raw, timelineCoordinates: columns.timeline.coordinates, timelineTimestamps: columns.timeline.timestamps,
    timelineAltitudes: columns.timeline.altitudes, processedMotion: {
      footprintTimestamps: columns.processed.timestamps, footprintCoordinates: columns.processed.coordinates,
      headings: columns.processed.altitudes, timeBounds: [result.videoStartSeconds * 1000, result.videoEndSeconds * 1000],
    },
  };
}
