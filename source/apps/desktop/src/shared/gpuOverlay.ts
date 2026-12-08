import type {FeatureCollection, Geometry} from "geojson";
import type {PointDataset} from "../../../../packages/data/src";
import type {LayerVisibility} from "../renderer/render-engine/LayerVisibility";

export interface GpuExportResult {
  path: string;
  videoBitsPerSecond?: number;
  encoder: "amf" | "media-foundation";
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
}
