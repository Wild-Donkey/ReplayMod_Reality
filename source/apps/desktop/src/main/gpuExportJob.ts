import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { encodeCompositeAudio, muxCompositeAudio } from "../../../../packages/media/src/raw-video";
import { GpuExportEncoder, type NativeHudInput, type NativeMapInput, type NativeSoftwareEncoding } from "./gpuExportEncoder";
import { publishCompletedVideo } from "./offlineExport";

export class GpuExportJob {
  private readonly encoder: GpuExportEncoder;
  private readonly encoded: string;
  private readonly muxed: string;
  private readonly audio?: {path: string; ready: Promise<void>};
  private readonly nativeMux: boolean;
  private readonly nativeAudio?: string;
  private readonly controller = new AbortController();
  private finishing?: Promise<string>;
  stats?: Awaited<ReturnType<GpuExportEncoder["finish"]>>;
  muxMs = 0;
  publishMs = 0;

  constructor(executable: string, private readonly ffmpeg: string, private readonly sourcePath: string,
    private readonly destination: string, fps: number, frames: number, private readonly offsetSeconds: number,
    bitrate?: number, mode: "composite" | "video" | "hud" | "map" = "composite", private readonly annexBFps?: number, hasAudio = false,
    nativeMap?: NativeMapInput, onVideoFrame?: (completed: number) => void, nativeHud?: NativeHudInput,
    software?: Omit<NativeSoftwareEncoding, "ffmpeg">, hdr10 = nativeMap?.hdr10 === true,
    private readonly replaceSelectedFile = false) {
    const temporary = path.join(path.dirname(destination), `.replay-gpu-${randomUUID()}`);
    const transparent = software?.codec === "vp9";
    const extension = transparent ? "webm" : annexBFps === undefined ? "mp4" : software?.codec === "hevc" ? "hevc" : "h264";
    this.encoded = `${temporary}.video.${extension}`;
    this.muxed = `${temporary}.muxed.mp4`;
    this.durationSeconds = frames / fps;
    this.nativeMux = mode !== "composite" && !transparent;
    if (this.nativeMux && hasAudio) this.nativeAudio = `${temporary}.audio.m4a`;
    this.encoder = new GpuExportEncoder(executable, sourcePath, this.encoded, fps, frames, offsetSeconds, bitrate, mode, nativeMap,
      this.nativeMux ? {ffmpeg, output: this.muxed, audio: this.nativeAudio, hdr10} : undefined,
      onVideoFrame, nativeHud, software && {...software, ffmpeg});
    if (hasAudio && !transparent && !this.nativeMux) {
      const file = `${temporary}.audio.m4a`;
      const ready = encodeCompositeAudio(ffmpeg, {sourcePath, offsetSeconds, durationSeconds: this.durationSeconds},
        file, this.controller.signal);
      void ready.catch(() => {});
      this.audio = {path: file, ready};
    }
  }

  private readonly durationSeconds: number;

  writeBatch(handle: bigint | "reuse", overlayTop: number, textureRows: number, count: number, decorations?: readonly string[]) {
    this.controller.signal.throwIfAborted();
    return this.encoder.writeBatch(handle, overlayTop, textureRows, count, decorations);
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
      if (!transparent && !this.nativeMux) {
        const started = performance.now();
        await this.audio?.ready;
        await muxCompositeAudio(this.ffmpeg, this.encoded, this.muxed, {
          sourcePath: this.sourcePath, offsetSeconds: this.offsetSeconds, durationSeconds: this.durationSeconds,
        }, signal, this.annexBFps, this.audio?.path);
        this.muxMs = performance.now() - started;
      }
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
    await this.audio?.ready.catch(() => {});
    const files = [this.encoded, this.muxed];
    if (this.audio) files.push(this.audio.path);
    if (this.nativeAudio) files.push(this.nativeAudio);
    await Promise.all(files.map(file => rm(file, {force: true}).catch(console.warn)));
  }
}
