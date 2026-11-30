export interface TimelineMetricsSettings {
  mode: "speed" | "density";
  densitySmoothingSeconds: number;
}

export const defaultTimelineMetrics: TimelineMetricsSettings = {
  mode: "speed", densitySmoothingSeconds: 60,
};

export interface PixelDensity {
  counts: Uint32Array;
  peak: number;
}
