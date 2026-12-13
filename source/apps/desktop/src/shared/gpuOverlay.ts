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

export interface GpuOverlaySnapshot {
  trajectory: PointDataset;
  movement?: PointDataset;
  visibility: LayerVisibility;
  annotations: FeatureCollection<Geometry>;
  showStats: boolean;
  showMap: boolean;
  heading?: {times: Float64Array; headings: Float64Array; start: number};
}

export type GpuOverlayRequest = Omit<GpuOverlaySnapshot, "heading"> & {headingStart?: number};
export type NativeGpuOverlayRequest = Omit<GpuOverlayRequest, "trajectory"> & {trajectoryId: number; movementId?: number};

export interface GpuOverlayStart {
  snapshot: GpuOverlaySnapshot;
  width: number;
  height: number;
  top: number;
  start: number;
  fps: number;
  frames: number;
  reuseFrames?: boolean;
  textureRows?: number;
  nativeDecorations?: boolean;
}

export interface GpuOverlayDecoration {
  timestamp: number;
  compass: {bearing: number; course: number};
  instruments?: {speed: number; altitude: number; grade: number};
}

export interface PreviewHudFrame {
  timestamp: number;
  stats?: {speed: number; altitude: number; grade: number};
  compass?: {bearing: number; course: number};
  trail?: {longitude: number; latitude: number; zoom: number};
}

export type NativeTrailInput = Pick<PointDataset, "timelineCoordinates" | "timelineTimestamps" | "processedMotion">;
