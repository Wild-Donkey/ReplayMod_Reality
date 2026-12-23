import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { GpuExportEncoder, type NativeHudInput, type NativeMapInput, type NativeSoftwareEncoding } from "./gpuExportEncoder";
import { publishCompletedVideo } from "./offlineExport";

export class GpuExportJob {
  private readonly encoder: GpuExportEncoder;
  private readonly encoded: string;
  private readonly muxed: string;
  private readonly nativeAudio?: string;
  private readonly controller = new AbortController();
  private finishing?: Promise<string>;
  stats?: Awaited<ReturnType<GpuExportEncoder["finish"]>>;
  publishMs = 0;

  constructor(executable: string, ffmpeg: string, sourcePath: string,
    private readonly destination: string, fps: number, frames: number, offsetSeconds: number,
    bitrate?: number, mode: "video" | "hud" | "map" = "video", annexBFps?: number, hasAudio = false,
    nativeMap?: NativeMapInput, onVideoFrame?: (completed: number) => void, nativeHud?: NativeHudInput,
    software?: Omit<NativeSoftwareEncoding, "ffmpeg">, hdr10 = nativeMap?.hdr10 === true,
    private readonly replaceSelectedFile = false) {
    const temporary = path.join(path.dirname(destination), `.replay-gpu-${randomUUID()}`);
    const transparent = software?.codec === "vp9";
    const extension = transparent ? "webm" : annexBFps === undefined ? "mp4" : software?.codec === "hevc" ? "hevc" : "h264";
    this.encoded = `${temporary}.video.${extension}`;
    this.muxed = `${temporary}.muxed.mp4`;
    if (!transparent && hasAudio) this.nativeAudio = `${temporary}.audio.m4a`;
    this.encoder = new GpuExportEncoder(executable, sourcePath, this.encoded, fps, frames, offsetSeconds, bitrate, mode, nativeMap,
      transparent ? undefined : {ffmpeg, output: this.muxed, audio: this.nativeAudio, hdr10},
      onVideoFrame, nativeHud, software && {...software, ffmpeg});
  }

  finish() {
    return this.finishing ??= this.finishFile();
  }

  private async finishFile() {
    const {signal} = this.controller;
    try {
      signal.throwIfAborted();
      this.stats = await this.encoder.finish();
      const transparent = this.encoded.endsWith(".webm");
      const started = performance.now();
      const output = await publishCompletedVideo(transparent ? this.encoded : this.muxed,
        this.destination, signal, this.replaceSelectedFile);
      this.publishMs = performance.now() - started;
      return output;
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
    const files = [this.encoded, this.muxed];
    if (this.nativeAudio) files.push(this.nativeAudio);
    await Promise.all(files.map(file => rm(file, {force: true}).catch(console.warn)));
  }
}
