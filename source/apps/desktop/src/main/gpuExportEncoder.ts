import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { assertCanStartChild, stopChild, trackChild } from "../../../../packages/media/src/childProcesses";

interface GpuEncoderStats {
  complete: number;
  sourceConversions?: number;
  directOverlayFrames?: number;
  copiedOverlayFrames?: number;
  directConversionFrames?: number;
  partialBackgroundCopies?: number;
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

export class GpuExportEncoder {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly closed: Promise<void>;
  private stderr = "";
  private nextFrame = 0;
  private stats?: GpuEncoderStats;
  private failure?: Error;
  private pending?: {end: number; resolve: () => void; reject: (error: Error) => void; timeout: ReturnType<typeof setTimeout>};

  constructor(executable: string, source: string, destination: string, fps: number,
    private readonly frames: number, offsetSeconds: number, bitrate = 8_000_000, plainVideo = false) {
    assertCanStartChild();
    this.child = trackChild(spawn(executable, [plainVideo ? "--stream-video" : "--stream-composite", source, destination, String(process.pid),
      String(fps), String(frames), String(Math.round(offsetSeconds * 10_000_000)), String(bitrate)],
    {windowsHide: true, stdio: ["pipe", "pipe", "pipe"]}));
    this.child.stderr.setEncoding("utf8").on("data", chunk => { this.stderr = (this.stderr + String(chunk)).slice(-8192); });
    this.child.stdin.on("error", error => this.fail(error));
    this.child.on("error", error => this.fail(error));
    createInterface({input: this.child.stdout}).on("line", line => {
      try {
        const message = JSON.parse(line) as {frame?: number; complete?: number} & Partial<GpuEncoderStats>;
        if (message.frame === this.nextFrame && this.pending) {
          this.nextFrame++;
          if (this.nextFrame === this.pending.end) {
            const {resolve, timeout} = this.pending;
            this.pending = undefined;
            clearTimeout(timeout);
            resolve();
          }
        } else if (message.complete === this.frames && this.nextFrame === this.frames) {
          this.stats = {...message, complete: this.frames};
        } else throw new Error("原生 GPU 编码器返回了无效的帧确认");
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        void stopChild(this.child);
      }
    });
    this.closed = new Promise(resolve => {
      this.child.once("close", code => {
        if (code !== 0 || !this.stats) {
          this.fail(new Error(this.stderr.trim() || `原生 GPU 编码中断（${code ?? "已终止"}）`));
        }
        resolve();
      });
    });
  }

  writeBatch(handle: bigint | "reuse", overlayTop: number, textureRows: number, count: number) {
    const frames = Array.from({length: count}, (_, band) => {
      const frameHandle = band > 0 && handle !== 0n ? "reuse" : handle;
      const mode = textureRows === 1 ? "cropped" : `cropped ${textureRows} ${band}`;
      return `${frameHandle} ${overlayTop} ${mode}`;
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
    if (this.failure) throw this.failure;
    if (this.nextFrame !== this.frames) throw new Error("GPU 导出帧未写完");
    this.child.stdin.end();
    const timeout = setTimeout(() => {
      this.fail(new Error("原生 GPU 编码收尾超时"));
      void stopChild(this.child);
    }, 15_000);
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
