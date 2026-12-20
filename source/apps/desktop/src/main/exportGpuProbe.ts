import { BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runChild } from "../../../../packages/media/src/childProcesses";
import type { MediaSource } from "../../../../packages/media/src";
import { GpuExportJob } from "./gpuExportJob";
import { GpuOverlayWindow, gpuOverlayTop, windowsTextureHandle } from "./gpuOverlayWindow";
import { findCompositeAudioMuxer } from "../../../../packages/media/src/raw-video";

interface ProbeOverlay {
  load: (window: BrowserWindow) => Promise<void>;
  center: readonly [number, number];
  width: number;
  height: number;
  showMap: boolean;
  textureRows: 1 | 2;
}

async function probeStream(executable: string, source: string, overlay: ProbeOverlay) {
  const output = path.join(tmpdir(), `replay-export-gpu-${randomUUID()}.mp4`);
  const frames = 59;
  const {textureRows} = overlay;
  const ffmpeg = await findCompositeAudioMuxer();
  if (!ffmpeg) throw new Error("未找到支持 AAC 的 FFmpeg");
  const top = gpuOverlayTop(overlay.height, overlay.showMap);
  const surface = new GpuOverlayWindow(overlay.width, (overlay.height - top) * textureRows);
  surface.window.webContents.on("console-message", event => {
    if (event.message.startsWith("[export-gpu]")) console.info(event.message);
  });
  let encoder: GpuExportJob | undefined;
  let completed: string | undefined;
  const signal = AbortSignal.timeout(120_000);
  try {
    await overlay.load(surface.window);
    console.info(`[export-gpu] Probe loaded ${overlay.width}×${overlay.height}, map=${overlay.showMap}, frames=${frames}`);
    const options = JSON.stringify({width: overlay.width, height: overlay.height, top, showStats: true, showMap: overlay.showMap, textureRows, trace: true});
    encoder = new GpuExportJob(executable, ffmpeg, source, output, 60, frames, 0);
    const [longitude, latitude] = overlay.center;
    const renderFrame = (frame: number) => {
      const timestamp = 1000 * frame / 60;
      const value = {longitude, latitude, bearing: frame * 3, course: 0, speed: 20, mapSpeed: 20, altitude: 40, grade: 0};
      const trail = [{longitude, latitude: latitude - 0.0005, time: timestamp - 500}, {longitude, latitude, time: timestamp}];
      const data = {index: frame, timestamp, value, covered: true, trail};
      return `await window.replayGpuOverlay.draw(${JSON.stringify(data)})`;
    };
    for (let frame = 0; frame < frames; frame += textureRows) {
      const end = Math.min(frame + textureRows, frames);
      const draws = Array.from({length: end - frame}, (_, index) => renderFrame(frame + index));
      const texture = await surface.frame(`(async () => {
        if (!window.replayGpuOverlay.stats().drawnFrames) window.replayGpuOverlay.initialize(${options});
        ${draws.join(";")}
      })()`, signal);
      if (!texture || texture === "reuse") throw new Error("GPU 诊断叠层帧为空");
      try {
        await encoder.writeBatch(windowsTextureHandle(texture), top, textureRows, end - frame);
        if (frame === 0 || end === frames) console.info(`[export-gpu] Probe encoded ${end}/${frames}`);
      } finally {
        texture.release();
      }
    }
    completed = await encoder.finish();
    const renderer = await surface.readStats();
    return JSON.stringify({frames, sharedTextures: surface.timings.capturedFrames, fps: 60, mapEnabled: overlay.showMap, renderer,
      capture: surface.timings, encoder: encoder.stats});
  } finally {
    try { await encoder?.cancel(); }
    finally { surface.close(); }
    if (completed) await rm(completed, {force: true}).catch(console.warn);
  }
}

export async function probeExportGpu(executable: string, source?: MediaSource, overlay?: Omit<ProbeOverlay, "width" | "height">) {
  const video = source?.tracks.find(track => track.kind === "video");
  const composite = source && video?.width && video.height ? source.sourcePath : undefined;
  if (composite && overlay && video?.width && video.height) {
    return probeStream(executable, composite, {...overlay, width: video.width, height: video.height});
  }
  const window = new BrowserWindow({
    width: video?.width ?? 1920, height: video?.height ?? 1080, useContentSize: true, show: false, transparent: true,
    webPreferences: {preload: path.join(__dirname, "preload.js"), sandbox: true, offscreen: {useSharedTexture: true}},
  });
  const contents = window.webContents;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let opening = false;
  let ready = false;
  try {
    const result = new Promise<string>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error("Electron 未交出 D3D11 共享纹理")), 8000);
      contents.on("paint", event => {
        const texture = event.texture;
        if (!texture) return;
        const handle = texture.textureInfo.handle.ntHandle;
        if (!ready || opening || !handle || (handle.length !== 8 && handle.length !== 4)) {
          texture.release();
          return;
        }
        opening = true;
        clearTimeout(timeout);
        const value = handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
        const output = path.join(tmpdir(), `replay-export-gpu-${randomUUID()}.mp4`);
        void (async () => {
          try {
            const share = [String(process.pid), String(value)];
            const {stdout} = await runChild(executable, [...share, output], {timeout: 15000, maxBuffer: 4096});
            resolve(stdout.trim());
          } catch (error) {
            reject(error);
          } finally {
            texture.release();
            await rm(output, {force: true}).catch(console.warn);
          }
        })();
      });
    });
    const html = "<body style='margin:0;display:flex;height:100vh'><div style='width:33.33%;background:#f008'></div><div style='width:33.33%;background:#0f0'></div></body>";
    const page = window.loadURL(`data:text/html,${encodeURIComponent(html)}`).then(() => {
      ready = true;
      contents.invalidate();
    });
    const [metadata] = await Promise.all([result, page]);
    return metadata;
  } finally {
    clearTimeout(timeout);
    window.destroy();
  }
}
