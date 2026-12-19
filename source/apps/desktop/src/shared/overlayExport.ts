import type { CompositeCodec, CompositeHardwareBackend, OverlayAtlas } from "../../../../packages/media/src/raw-video";
import type { MediaSource } from "../../../../packages/media/src/types";

export interface CompositeExportRequest {
  readonly sourcePath: string;
  readonly offsetSeconds: number;
  readonly codec: CompositeCodec;
  readonly preferHardware?: boolean;
  readonly hardwareQuality?: number;
  readonly transparentOverlay?: boolean;
  readonly hdr10?: boolean;
  readonly gpuEncoder?: "amf" | "software";
}

export interface OfflineExportOptions {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly bitrate: number;
  readonly crf?: number;
  readonly cpuUsed?: 2 | 4 | 5;
  readonly start: number;
  readonly end: number;
  readonly segmentMilliseconds?: number;
}
export interface OfflineExportSession {
  readonly id: string;
  readonly segmentCount: number;
  readonly hardware?: CompositeHardwareBackend;
}
export interface OfflineExportSegment {readonly path: string; readonly frames: number; readonly sampleBytes?: number}

/** Pack the minimap and the two halves of the instrument row for compositing. */
export function compositeOverlayAtlas(width: number, height: number): OverlayAtlas | undefined {
  if (width < 16 || height < 16) return undefined;
  const evenX = (x: number) => 2 * Math.floor(x * width / 3840);
  const evenY = (y: number) => 2 * Math.floor(y * height / 2160);
  const mapWidth = evenX(464), mapTop = evenY(640);
  const bottom = Math.min(height, 2 * Math.ceil(height * 1048 / 2160));
  const statsTop = evenY(880), split = evenX(1192);
  const statsHeight = bottom - statsTop;
  return {
    width: mapWidth + Math.max(split - mapWidth, width - split),
    height: Math.max(bottom - mapTop, statsHeight * 2),
    regions: [
      {x: 0, y: mapTop, width: mapWidth, height: bottom - mapTop, atlasX: 0, atlasY: 0},
      {x: mapWidth, y: statsTop, width: split - mapWidth, height: statsHeight, atlasX: mapWidth, atlasY: 0},
      {x: split, y: statsTop, width: width - split, height: statsHeight, atlasX: mapWidth, atlasY: statsHeight},
    ],
  };
}

export function compositeSourceDuration(source: MediaSource) {
  const video = source.tracks.find(track => track.kind === "video");
  if (!video) return null;
  const duration = [video.durationSeconds, source.durationSeconds]
    .filter((value): value is number => value !== null && Number.isFinite(value) && value > 0);
  return duration.length ? Math.min(...duration) : null;
}

export class OfflineFramePlan {
  readonly totalFrames: number;
  readonly framesPerSegment: number;
  readonly segmentCount: number;
  constructor(readonly options: OfflineExportOptions) {
    this.options = Object.freeze({...options});
    const {width, height, fps, bitrate, crf, cpuUsed, start, end, segmentMilliseconds} = this.options;
    if (![width, height, fps, bitrate, start, end].every(Number.isFinite)
      || !Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 || width > 8192 || height > 8192 || width % 2 || height % 2
      || !Number.isInteger(fps) || fps < 1 || fps > 120 || end <= start
      || (segmentMilliseconds !== undefined && (!Number.isFinite(segmentMilliseconds) || segmentMilliseconds < 1000))) throw new Error("Invalid offline export options");
    const validRateControl = crf === undefined
      ? bitrate >= 100_000 && bitrate <= 200_000_000
      : bitrate === 0 && Number.isInteger(crf) && crf >= 0 && crf <= 63;
    if (!validRateControl) throw new Error("Invalid VP9 rate control settings");
    if (cpuUsed !== undefined && ![2, 4, 5].includes(cpuUsed)) throw new Error("Invalid VP9 encoding preset");
    const frames = (end - start) * fps / 1000;
    this.totalFrames = Math.max(1, Math.ceil(frames - Number.EPSILON * Math.max(1, frames) * 4));
    this.framesPerSegment = segmentMilliseconds === undefined
      ? this.totalFrames
      : Math.max(1, Math.round(segmentMilliseconds * fps / 1000));
    this.segmentCount = Math.ceil(this.totalFrames / this.framesPerSegment);
    if (!Number.isSafeInteger(this.totalFrames) || !Number.isSafeInteger(this.framesPerSegment)) throw new Error("Export frame count exceeds the supported range");
  }
  segmentFrames(segment: number) {
    this.checkSegment(segment);
    return Math.min(this.framesPerSegment, this.totalFrames - segment * this.framesPerSegment);
  }
  frame(segment: number, index: number) {
    const count = this.segmentFrames(segment);
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new Error("Export frame index is out of range");
    const frame = segment * this.framesPerSegment + index;
    return {frame, timestamp: this.options.start + frame * 1000 / this.options.fps, progress: (frame + 1) / this.totalFrames};
  }
  private checkSegment(segment: number) {
    if (!Number.isInteger(segment) || segment < 0 || segment >= this.segmentCount) throw new Error("Export segment index is out of range");
  }
}
