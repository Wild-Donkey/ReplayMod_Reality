import type {FeatureCollection, Geometry} from "geojson";
import type {PointDataset} from "../../../../packages/data/src";
import type {LayerVisibility} from "../renderer/render-engine/LayerVisibility";

export interface GpuExportResult {
  path: string;
  sampleBytes?: number;
  videoBitsPerSecond?: number;
  encoder: "amf" | "media-foundation" | "software";
  ffmpegHardware?: "nvenc" | "qsv" | "amf" | "videotoolbox";
}

export interface NativeGpuOverlayRequest {
  trajectoryId: number;
  visibility: LayerVisibility;
  annotations: FeatureCollection<Geometry>;
  showStats: boolean;
  showMap: boolean;
  headingStart?: number;
}

export interface PreviewHudFrame {
  timestamp: number;
  stats?: {speed: number; altitude: number; grade: number};
  compass?: {bearing: number; course: number};
  trail?: {longitude: number; latitude: number; zoom: number};
}

export type NativeTrailInput = Pick<PointDataset, "timelineCoordinates" | "timelineTimestamps" | "processedMotion">;

export interface NativeHeadingTrack {
  start: number;
  times: Float64Array;
  headings: Float64Array;
  anchors: readonly {time: number; offset: number}[];
}
