import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { encodeCompositeAudio, muxCompositeAudio } from "../../../../packages/media/src/raw-video";
import { GpuExportEncoder } from "./gpuExportEncoder";
import { publishCompletedVideo } from "./offlineExport";

export class GpuExportJob {
  private readonly encoder: GpuExportEncoder;
  private readonly encoded: string;
  private readonly muxed: string;
  private readonly audio?: {path: string; ready: Promise<void>};
  private readonly controller = new AbortController();
  private finishing?: Promise<string>;
  stats?: Awaited<ReturnType<GpuExportEncoder["finish"]>>;

  constructor(executable: string, private readonly ffmpeg: string, private readonly sourcePath: string,
    private readonly destination: string, fps: number, frames: number, private readonly offsetSeconds: number,
    bitrate?: number, plainVideo = false, private readonly annexBFps?: number, hasAudio = false) {
    const temporary = path.join(path.dirname(destination), `.replay-gpu-${randomUUID()}`);
    this.encoded = `${temporary}.video.${annexBFps === undefined ? "mp4" : "h264"}`;
    this.muxed = `${temporary}.muxed.mp4`;
    this.durationSeconds = frames / fps;
    this.encoder = new GpuExportEncoder(executable, sourcePath, this.encoded, fps, frames, offsetSeconds, bitrate, plainVideo);
    if (hasAudio) {
      const file = `${temporary}.audio.m4a`;
      const ready = encodeCompositeAudio(ffmpeg, {sourcePath, offsetSeconds, durationSeconds: this.durationSeconds},
        file, this.controller.signal);
      void ready.catch(() => {});
      this.audio = {path: file, ready};
    }
  }

  private readonly durationSeconds: number;

  writeBatch(handle: bigint | "reuse", overlayTop: number, textureRows: number, count: number) {
    this.controller.signal.throwIfAborted();
    return this.encoder.writeBatch(handle, overlayTop, textureRows, count);
  }

  finish() {
    return this.finishing ??= this.finishFile();
  }

  private async finishFile() {
    const {signal} = this.controller;
    try {
      signal.throwIfAborted();
      this.stats = await this.encoder.finish();
      await this.audio?.ready;
      await muxCompositeAudio(this.ffmpeg, this.encoded, this.muxed, {
        sourcePath: this.sourcePath, offsetSeconds: this.offsetSeconds, durationSeconds: this.durationSeconds,
      }, signal, this.annexBFps, this.audio?.path);
      return await publishCompletedVideo(this.muxed, this.destination, signal);
    } finally {
      this.controller.abort();
      await this.clean();
    }
  }

  async cancel() {
    this.controller.abort();
    await this.encoder.cancel();
    if (this.finishing) await this.finishing.catch(() => {});
    else await this.clean();
  }

  private async clean() {
    await this.audio?.ready.catch(() => {});
    const files = [this.encoded, this.muxed];
    if (this.audio) files.push(this.audio.path);
    await Promise.all(files.map(file => rm(file, {force: true}).catch(console.warn)));
  }
}
