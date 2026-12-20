export interface TimelineMetricSamples {
  timestamps: Float64Array;
  coordinates: Float64Array;
}

export interface TimelineMetricDataset extends TimelineMetricSamples {
  photos: Float64Array;
  trajectory?: TimelineMetricSamples;
  processed?: TimelineMetricSamples & { bounds: readonly [number, number] };
}

export const timelineMetricOperations = ["speed", "density", "footprintPixels", "photoPixels", "rawSpeed", "coverage", "frameMetrics", "mapFrameMetrics"] as const;

export interface TimelineMetricQuery {
  operation: typeof timelineMetricOperations[number];
  start: number;
  end: number;
  count: number;
  bandwidth?: number;
  times?: Float64Array;
  frameGrid?: {firstIndex: number; fps: number};
}

export function timelineQueryTimes(query: TimelineMetricQuery): Float64Array | undefined {
  const {operation, start, count, times, frameGrid} = query;
  if (!frameGrid) return times;
  if (!frameMetricStride(operation) || times !== undefined || !Number.isFinite(start) ||
      !Number.isSafeInteger(count) || count < 0 || count > 1_000_000 ||
      !Number.isSafeInteger(frameGrid.firstIndex) || frameGrid.firstIndex < 0 ||
      frameGrid.firstIndex + count > Number.MAX_SAFE_INTEGER ||
      !Number.isFinite(frameGrid.fps) || frameGrid.fps <= 0 || frameGrid.fps > 120) {
    throw new Error("Invalid timeline frame grid");
  }
  return Float64Array.from({length: count}, (_, offset) => start + (frameGrid.firstIndex + offset) * 1000 / frameGrid.fps);
}

export function frameMetricQuery(start: number, firstIndex: number, fps: number, count: number,
    compact: boolean, operation: "frameMetrics" | "mapFrameMetrics" = "frameMetrics"): TimelineMetricQuery {
  const query: TimelineMetricQuery = {operation, start, end: start, count, frameGrid: {firstIndex, fps}};
  return compact ? query : {operation, start, end: start, count, times: timelineQueryTimes(query)};
}

export function frameMetricStride(operation: TimelineMetricQuery["operation"]) {
  return operation === "mapFrameMetrics" ? 4 : operation === "frameMetrics" ? 2 : 0;
}
