import type { PackedMotionGpsResult } from "./motionGpsWire";

export interface TrajectoryColumnSamples {
  timestamps: Float64Array;
  coordinates: Float64Array;
  altitudes: Float64Array;
}

export type TrajectoryColumnQuery =
  | {kind: "select"; datasetId: number; start: number; duration: number}
  | {kind: "select"; timestamps: Float64Array; start: number; duration: number}
  | {kind: "merge"; raw: TrajectoryColumnSamples; result: PackedMotionGpsResult};

export interface DerivedTrajectoryColumns {
  timeline: TrajectoryColumnSamples;
  processed: TrajectoryColumnSamples;
}


export interface NativeMotionDisplay {
  nativeDatasetId: number;
  display: DerivedTrajectoryColumns;
  pointCount: number;
  videoStartSeconds: number;
  videoEndSeconds: number;
  fittedWindows: number;
  attitudeConstraints: number;
  bridgedIntervals: number;
  reason: string;
}
