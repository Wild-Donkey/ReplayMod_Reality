import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { delimiter } from "node:path";
import type {PointDataset} from "../../../../packages/data/src";
import type {NativeTrailInput} from "../shared/gpuOverlay";
import { assertCanStartChild, stopChild, trackChild } from "../../../../packages/media/src/childProcesses";

interface GpuEncoderStats {
  directAmfFrames?: number;
  encoderPipeBytes?: number;
  complete: number;
  sourceConversions?: number;
  directOverlayFrames?: number;
  copiedOverlayFrames?: number;
  directConversionFrames?: number;
  partialBackgroundCopies?: number;
  instrumentFrames?: number;
  nativeMapFrames?: number;
  p010CompositionMs?: number;
  nativeTrailFrames?: number;
  reusedVideoFrames?: number;
  reusedOverlayFrames?: number;
  nativeElapsedMs?: number;
  setupMs?: number;
  overlayWaitMs?: number;
  decodeAndSourceConversionMs?: number;
  blendSubmissionMs?: number;
  nv12ConversionMs?: number;
  encoderWriteMs?: number;
  encoderFinalizeMs?: number;
  nativePostEncodeMs?: number;
  encoderSurfaceCapacity?: number;
  encoderViewsCreated?: number;
  overlayViewsCreated?: number;
  targetVideoBitrate?: number;
  encoderInputFps?: number;
  encoderOutputFps?: number;
  encoderNegotiatedBitrate?: number;
  videoFileBytes?: number;
  videoFileBitsPerSecond?: number;
  peakWorkingSetBytes?: number;
  peakCommitBytes?: number;
  sampledPeakLocalGpuBytes?: number;
  sampledPeakNonlocalGpuBytes?: number;
}

export interface NativeSoftwareEncoding {
  ffmpeg: string;
  codec: "h264" | "hevc" | "vp9";
  width: number;
  height: number;
  crf?: number;
  cpuUsed?: number;
  hardwareArguments?: string[];
}

export interface NativeHudInput {
  trajectory: PointDataset;
  frameGrid: { start: number; showStats: boolean; onFrame: (completed: number) => void };
}

export interface NativeMapInput extends NativeHudInput {
  hdr10?: boolean;
  style: string;
  libraries: string;
  cachePath: string;
  movement: PointDataset;
  drawTrail: boolean;
  meterTerrain: boolean;
  heading?: {
    start: number;
    times: Float64Array;
    headings: Float64Array;
    anchors: readonly {time: number; offset: number}[];
  };
}

export function* nativeTrailChunks(trajectory?: NativeTrailInput, command: "trail" | "camera-track" | "course-track" = "trail") {
  const count = trajectory?.timelineTimestamps.length ?? 0;
  const processed = command === "camera-track" ? undefined : trajectory?.processedMotion;
  yield `${command} ${count} ${processed?.footprintTimestamps.length ?? 0} ${processed?.timeBounds[0] ?? 0} ${processed?.timeBounds[1] ?? 0}\n`;
  if (!trajectory) return;
  for (let first = 0; first < count; first += 256) {
    let lines = "";
    for (let i = first; i < Math.min(first + 256, count); i++) {
      lines += `${trajectory.timelineCoordinates[i * 2]} ${trajectory.timelineCoordinates[i * 2 + 1]} ${trajectory.timelineTimestamps[i]}\n`;
    }
    yield lines;
  }
  if (processed) for (let first = 0; first < processed.footprintTimestamps.length; first += 256) {
    yield `${processed.footprintTimestamps.slice(first, first + 256).join("\n")}\n`;
  }
}

export function* nativeMapSceneChunks({style, trajectory, movement, drawTrail, meterTerrain, heading, frameGrid}: NativeMapInput) {
  yield `${style}\n`;
  yield* nativeGridChunks({trajectory, frameGrid}, {movement, drawTrail, meterTerrain, heading});
}

function* nativeGridChunks({trajectory, frameGrid}: NativeHudInput,
  {movement, drawTrail, meterTerrain, heading}: Partial<NativeMapInput> = {}) {
  for (const chunk of nativeTrailChunks(trajectory, drawTrail ? "trail" : "camera-track")) yield chunk;
  yield "altitude-track\n";
  for (let first = 0; first < trajectory.timelineTimestamps.length; first += 256) {
    const values = Array.from(trajectory.timelineAltitudes.slice(first, first + 256), value => Number.isFinite(value) ? value : "-");
    yield `${values.join("\n")}\n`;
  }
  for (const chunk of nativeTrailChunks(movement, "course-track")) yield chunk;
  const processed = trajectory.processedMotion;
  const bounds = processed?.timeBounds ?? [0, 0];
  yield `speed-track ${trajectory.footprintTimestamps.length} ${processed?.footprintTimestamps.length ?? 0} ${bounds.join(" ")}\n`;
  for (const samples of [trajectory, processed]) {
    if (!samples) continue;
    const {footprintTimestamps: times, footprintCoordinates: coordinates} = samples;
    for (let first = 0; first < times.length; first += 256) {
      let lines = "";
      for (let index = first; index < Math.min(first + 256, times.length); index++) {
        lines += `${times[index]} ${coordinates[index * 2]} ${coordinates[index * 2 + 1]}\n`;
      }
      yield lines;
    }
  }
  yield `heading-track ${heading?.start ?? 0} ${heading?.times.length ?? 0} ${heading?.anchors.length ?? 0}\n`;
  if (heading) {
    for (let first = 0; first < heading.times.length; first += 256) {
      const lines = [];
      for (let index = first; index < Math.min(first + 256, heading.times.length); index++) {
        const yaw = heading.headings[index];
        lines.push(`${heading.times[index]} ${Number.isFinite(yaw) ? yaw : "-"}\n`);
      }
      yield lines.join("");
    }
    yield heading.anchors.map(({time, offset}) => `${time} ${offset}\n`).join("");
  }
  yield `frame-grid ${frameGrid.start} ${Number(frameGrid.showStats)} ${Number(meterTerrain ?? false)}\n`;
}

export class GpuExportEncoder {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly closed: Promise<void>;
  private readonly inputReady: Promise<void>;
  private stderr = "";
  private nextFrame = 0;
  private stats?: GpuEncoderStats;
  private failure?: Error;
  private mapTimeout?: ReturnType<typeof setTimeout>;
  private readonly autonomous: boolean;
  private pending?: {end: number; resolve: () => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout>};

  constructor(executable: string, source: string, destination: string, fps: number,
    private readonly frames: number, offsetSeconds: number, bitrate = 8_000_000,
    mode: "composite" | "video" | "hud" | "map" = "composite", nativeMap?: NativeMapInput,
    nativeMux?: {ffmpeg: string; output: string; audio?: string; hdr10: boolean},
    onVideoFrame?: (completed: number) => void, nativeHud?: NativeHudInput, software?: NativeSoftwareEncoding) {
    assertCanStartChild();
    this.autonomous = nativeMap !== undefined || nativeHud !== undefined || mode === "video";
    const range = [String(fps), String(frames), String(Math.round(offsetSeconds * 10_000_000)), String(bitrate)];
    const args = software ? [nativeMux ? "--stream-software-file" : "--stream-software", source, destination, software.ffmpeg, ...range, mode,
      software.codec === "vp9" ? "libvpx-vp9" : software.codec === "hevc" ? "libx265" : "libx264", String(software.crf ?? "-"),
      software.cpuUsed === 5 ? "veryfast" : software.cpuUsed === 2 ? "slow" : "medium",
      String(software.width), String(software.height), ...(nativeMux ? [nativeMux.output, nativeMux.audio ?? ""] : []),
      ...(software.hardwareArguments ?? [])]
      : nativeMux ? [`--stream-${nativeMux.hdr10 ? "hdr10-" : ""}${mode}-file`,
      source, destination, nativeMux.output, nativeMux.ffmpeg, ...range,
      ...(nativeMux.audio ? [nativeMux.audio] : [])] : [nativeHud ? "--stream-hud-grid" : `--stream-${mode}`, source, destination, String(process.pid), ...range];
    this.finishTimeout = nativeMux ? Math.max(15_000, Math.ceil(frames / fps) * 250) : 15_000;
    this.child = trackChild(spawn(executable, args,
    {windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: nativeMap ? {...process.env, PATH: `${nativeMap.libraries}${delimiter}${process.env.PATH ?? ""}`,
        REPLAYMOD_NATIVE_MAP_CACHE: nativeMap.cachePath} : undefined}));
    this.child.stderr.setEncoding("utf8").on("data", chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8192); });
    this.child.stdin.on("error", error => {
      if (!this.autonomous) this.fail(error);
    });
    this.child.on("error", error => this.fail(error));
    let nativeEncodedAt: number | undefined;
    createInterface({input: this.child.stdout}).on("line", line => {
      try {
        const message = JSON.parse(line) as {frame?: number; complete?: number} & Partial<GpuEncoderStats>;
        if (message.frame === this.nextFrame && this.nextFrame < this.frames && this.autonomous) {
          this.nextFrame++;
          ((nativeMap ?? nativeHud)?.frameGrid.onFrame ?? onVideoFrame)?.(this.nextFrame);
          this.mapTimeout?.refresh();
        } else if (message.frame === this.nextFrame && this.pending) {
          this.nextFrame++;
          if (this.nextFrame === this.pending.end) {
            const {resolve, timeout} = this.pending;
            this.pending = undefined;
            clearTimeout(timeout);
            resolve();
          }
        } else if (message.complete === this.frames && this.nextFrame === this.frames) {
          this.stats = {...message, complete: this.frames};
          nativeEncodedAt = performance.now();
          if (this.autonomous) this.setMapTimeout(this.finishTimeout, "原生 GPU 编码收尾超时");
        } else throw new Error("原生 GPU 编码器返回了无效的帧确认");
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        void stopChild(this.child);
      }
    });
    this.closed = new Promise(resolve => {
      this.child.once("close", code => {
        clearTimeout(this.mapTimeout);
        if (code !== 0 || !this.stats) {
          this.fail(new Error(this.stderr.trim() || `原生 GPU 编码中断（${code ?? "已终止"}）`));
        } else if (nativeMux && nativeEncodedAt !== undefined) {
          this.stats.nativePostEncodeMs = performance.now() - nativeEncodedAt;
        }
        resolve();
      });
    });
    if (this.autonomous) this.setMapTimeout(65_000, "原生 GPU 导出长时间未返回帧进度");
    if (mode === "video") this.child.stdin.end();
    const chunks = nativeMap ? nativeMapSceneChunks(nativeMap) : nativeHud ? nativeGridChunks(nativeHud) : null;
    this.inputReady = chunks ? this.writeSceneInput(chunks).then(() => { this.child.stdin.end(); }) : Promise.resolve();
    void this.inputReady.catch(() => {});
  }

  private writeInput(data: string) {
    return new Promise<void>((resolve, reject) => {
      this.child.stdin.write(data, error => error ? reject(error) : resolve());
    });
  }

  private async writeSceneInput(chunks: Iterable<string>) {
    for (const chunk of chunks) await this.writeInput(chunk);
  }

  private readonly finishTimeout: number;

  private setMapTimeout(milliseconds: number, message: string) {
    clearTimeout(this.mapTimeout);
    this.mapTimeout = setTimeout(() => {
      this.fail(new Error(message));
      void stopChild(this.child);
    }, milliseconds);
  }

  writeBatch(handle: bigint | "reuse", overlayTop: number, textureRows: number, count: number, decorations?: readonly string[]) {
    const frames = Array.from({length: count}, (_, band) => {
      const frameHandle = band > 0 && handle !== 0n ? "reuse" : handle;
      const mode = textureRows === 1 ? "cropped" : `cropped ${textureRows} ${band}`;
      const decoration = decorations?.[band];
      return `${frameHandle} ${overlayTop} ${mode}${decoration ? ` | ${decoration}` : ""}`;
    });
    return this.writeFrames(frames);
  }


  private writeFrames(frames: string[]) {
    if (this.failure) return Promise.reject(this.failure);
    const end = this.nextFrame + frames.length;
    if (this.pending || !frames.length || end > this.frames) return Promise.reject(new Error("GPU 导出帧超出协议范围"));
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.fail(new Error(`原生 GPU 编码未确认第 ${this.nextFrame} 帧`));
        void stopChild(this.child);
      }, 15_000);
      this.pending = {end, resolve, reject, timeout};
      this.child.stdin.write(frames.map((frame, offset) => `frame ${this.nextFrame + offset} ${frame}\n`).join(""));
    });
  }

  async finish() {
    if (this.autonomous) {
      const inputFailure: unknown = await this.inputReady.then(() => undefined, error => error);
      await this.closed;
      if (this.failure) throw this.failure;
      if (inputFailure) throw inputFailure;
      if (!this.stats) throw new Error("GPU 导出统计未返回");
      return this.stats;
    }
    if (this.failure) throw this.failure;
    if (this.nextFrame !== this.frames) throw new Error("GPU 导出帧未写完");
    this.child.stdin.end();
    const timeout = setTimeout(() => {
      this.fail(new Error("原生 GPU 编码收尾超时"));
      void stopChild(this.child);
    }, this.finishTimeout);
    try {
      await this.closed;
      if (this.failure) throw this.failure;
      if (!this.stats) throw new Error("GPU 导出统计未返回");
      return this.stats;
    } finally {
      clearTimeout(timeout);
    }
  }

  async cancel() {
    await stopChild(this.child);
  }

  private fail(error: Error) {
    this.failure ??= error;
    const pending = this.pending;
    this.pending = undefined;
    if (pending) {
      clearTimeout(pending.timeout);
      pending.reject(this.failure);
    }
  }
}
