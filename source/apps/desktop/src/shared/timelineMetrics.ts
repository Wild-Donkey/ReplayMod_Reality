export interface TimelineMetricSamples {
  timestamps: Float64Array;
  coordinates: Float64Array;
}

export interface TimelineMetricDataset extends TimelineMetricSamples {
  photos: Float64Array;
  processed?: TimelineMetricSamples & { bounds: readonly [number, number] };
}

export const timelineMetricOperations = ["speed", "density", "footprintPixels", "photoPixels", "rawSpeed", "coverage", "frameMetrics"] as const;

export interface TimelineMetricQuery {
  operation: typeof timelineMetricOperations[number];
  start: number;
  end: number;
  count: number;
  bandwidth?: number;
  times?: Float64Array;
}
