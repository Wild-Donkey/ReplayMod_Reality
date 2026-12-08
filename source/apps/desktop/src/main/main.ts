import "./guardStdio";
import { prepareWindows } from "./windowsSetup";
import {GPS_PROGRESS_CHANNEL,GPS_RESULT_CHANNEL,POST_GPS_CHANNEL,type MotionGpsProgress,type MotionGpsRequest} from "../shared/mediaAlignment";
import { normalizeTrajectorySampleRate } from "./nativeTrajectoryFit";
import type {MotionGpsWireUpdate,PackedMotionGpsResult} from "../shared/motionGpsWire";
import { LatestJobQueue } from "./latestJobQueue";
import type { TrajectoryWorkerInput, TrajectoryWorkerOutput } from "./trajectoryWorker";
import { Worker } from "node:worker_threads";
import { killChildren, stopChildren } from "../../../../packages/media/src/childProcesses";
import { extractDjiOrientation } from "../../../../packages/media/src/dji";
import { installShutdown } from "./shutdown";
import { processNativeTrajectoryColumns } from "./nativeTrajectoryColumns";
import type { TrajectoryColumnQuery } from "../shared/trajectoryColumns";
import { NativeTimelineMetrics } from "./nativeTimelineMetrics";
import type { TimelineMetricDataset, TimelineMetricQuery } from "../shared/timelineMetrics";
import { detectNativeFlights } from "./nativeFlightDetection";
import { NativeFootprintLod } from "./nativeFootprintLod";
import { CLOSE_FOOTPRINT_LOD_CHANNEL, FOOTPRINT_LOD_CHANNEL, type FootprintLodSamples, type FootprintLodView } from "../shared/footprintLod";
import { restorePointColumns } from "./restorePointColumns";
import { encodeFlightGroundSnapshot, NativeDatasets } from "./nativeDatasets";
import {restoreDataset,resolveDatasetSource} from "./restoreDataset";
import {LocalSpeech} from "./localSpeech";
import { renderAudioEdit, saveRecordedAudio } from "../../../../packages/media/src/audio-edit";
import { audioOutputCues, validateAudioBlocks, refineAudioBlock, coarseAudioBlocks, type AudioDocument, type AudioBlock } from "../../../../packages/media/src/audio-document";
import {registerMediaPreviewScheme,installMediaPreviewProtocol} from "./mediaPreviewProtocol";
import { OfflineExportManager } from "./offlineExport";
import { probeExportGpu } from "./exportGpuProbe";
import { GpuExportJob } from "./gpuExportJob";
import { createGpuOverlaySurface, gpuOverlayTop, windowsTextureHandle } from "./gpuOverlayWindow";
import type { GpuExportResult, GpuOverlayRequest, GpuOverlaySnapshot } from "../shared/gpuOverlay";
import { clipOverlayDataset, sample } from "../renderer/features/export/OverlayTrajectory";
import { sortedBound } from "../renderer/shared/sortedBounds";
import { defaultLayerVisibility } from "../renderer/render-engine/LayerVisibility";
import { compileAnnotationGeometry } from "../renderer/render-engine/AnnotationGeometry";
import { parseAnnotationProject } from "../renderer/features/annotations/annotations";
import { ALIGN_MEDIA_CHANNEL, alignedMediaStart, splitAlignmentOffset, validAlignmentOffset, type MediaAlignmentRequest, type MediaAlignmentResult } from "../shared/mediaAlignment";
import { shiftVideoTimestamps } from "../../../../packages/media/src/video-timestamps";
import { compositeOverlayAtlas, compositeSourceDuration, OfflineFramePlan, type CompositeExportRequest, type OfflineExportOptions } from "../shared/overlayExport";
import { findCompositeAudioMuxer, findCompositeVideoEncoder, findHardwareCompositeEncoder, findTransparentVideoEncoder, type VideoCompositeInput } from "../../../../packages/media/src/raw-video";
import { installDisplayHDR } from "./displayHDR";
import { AppStorage } from "./storage";
import { storagePaths } from "./storage/paths";
import { windowBackgroundOptions } from "./windowBackground";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { access, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { app, BrowserWindow, dialog, ipcMain, shell, net, Menu, screen, type OpenDialogOptions, type WebContents } from "electron";
import { installScrollInput } from "./scrollInput";
import { MENU_ACTION_CHANNEL, MENU_STATE_CHANNEL, type MenuAction, type MenuState } from "../shared/menu";
import { buildAirportNameZhQueryUrl, pickChineseNameFromCsv } from "../shared/airportNameZh";
import { MapResources } from "./mapResources";
import type { ConfirmedFlightRecord, ConfirmedFlightsFile, FlightGroundResume, FlightScreeningCache } from "../shared/confirmedFlight";
import { defaultUserArchive, type UserArchive } from "../shared/userArchive";
import path from "node:path";
import type { PointDataset } from "../../../../packages/data/src";
import {
  probeMediaFile,
  serializeSrt,
} from "../../../../packages/media/src";
import type {
  MediaSource,
  OrientationSample,
  SavedSubtitleTrack,
  SubtitleTrack,
} from "../../../../packages/media/src";

prepareWindows();
registerMediaPreviewScheme();

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;
declare const MAIN_WINDOW_VITE_NAME: string;

const OPEN_LOCATION_CSV_CHANNEL = "data:open-location-csv";
const LOAD_DEFAULT_LOCATION_CSV_CHANNEL = "data:load-default-location-csv";
const AIRPORTS_URL = "https://davidmegginson.github.io/ourairports-data/airports.csv";
const AIRPORTS_CACHE_KEY = "airports-ourairports-v1";
const OPEN_MEDIA_CHANNEL = "media:open";
const TRANSCRIBE_MEDIA_CHANNEL = "media:transcribe";
const SAVE_SUBTITLES_CHANNEL = "media:save-subtitles";

const offlineExports = new OfflineExportManager();
const gpuExports = new Map<number, {id: string; controller: AbortController; done: Promise<GpuExportResult | null>}>();
const gpuExecutable = () => app.isPackaged
  ? path.join(process.resourcesPath, "export-texture-win.exe")
  : path.resolve("native/build/export-texture-win.exe");
const gpuExportAvailable = () => process.platform === "win32" && existsSync(gpuExecutable());
const amfGpuExecutable = () => app.isPackaged
  ? path.join(process.resourcesPath, "export-texture-amf-win.exe")
  : path.resolve("native/build/export-texture-amf-win.exe");
const amfGpuExportAvailable = () => gpuExportAvailable() && existsSync(amfGpuExecutable()) &&
  existsSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "amfrt64.dll"));

function loadGpuOverlay(window: BrowserWindow) {
  const query = {surface: "gpu-export"};
  if (MAIN_WINDOW_VITE_DEV_SERVER_URL) {
    const url = new URL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
    url.searchParams.set("surface", query.surface);
    return window.loadURL(url.href);
  }
  return window.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`), {query});
}

async function runGpuExport(sender: WebContents | undefined, id: string, options: OfflineExportOptions,
  request: CompositeExportRequest, snapshot: GpuOverlayRequest | null, signal: AbortSignal,
  diagnostic?: {destination: string; textureRows?: 1 | 2 | 4}) {
  if (!gpuExportAvailable() || request.codec !== "h264" || options.crf !== undefined ||
      options.bitrate < 100000 || options.bitrate > 200000000 || (snapshot && snapshot.trajectory.nativeDatasetId === undefined) ||
      !openedMediaPaths.has(request.sourcePath)) throw new Error("GPU 共享纹理导出需要已载入的视频、H.264 和固定码率。");
  const plan = new OfflineFramePlan(options);
  const {source, revision} = await probeAlignedMedia(request.sourcePath);
  const video = source.tracks.find(track => track.kind === "video");
  const duration = compositeSourceDuration(source);
  if (video?.width !== options.width || video.height !== options.height || duration === null ||
      !Number.isFinite(request.offsetSeconds) || request.offsetSeconds < 0 || plan.segmentCount !== 1 ||
      request.offsetSeconds + (options.end - options.start) / 1000 > duration + .001) {
    throw new Error("GPU 共享纹理导出需要与原片相同的画面尺寸，且导出区间必须在视频范围内。");
  }
  const ffmpeg = await findCompositeAudioMuxer();
  if (!ffmpeg) throw new Error("未找到支持 AAC 的 FFmpeg。");
  const useAmf = request.gpuEncoder === "amf" || process.env.REPLAYMOD_GPU_ENCODER === "amf";
  const executable = useAmf ? amfGpuExecutable() : gpuExecutable();
  if (!existsSync(executable)) throw new Error(useAmf ? "Windows 构建未包含 AMD AMF 编码器。" : "Windows 原生 GPU 编码器不存在。");
  signal.throwIfAborted();
  const selection = diagnostic ? {canceled: false, filePath: diagnostic.destination} :
    await dialog.showSaveDialog({title: "导出 GPU 合成 MP4",
    defaultPath: `${path.parse(request.sourcePath).name}-成片.mp4`, filters: [{name: "MP4", extensions: ["mp4"]}]});
  signal.throwIfAborted();
  if (selection.canceled || !selection.filePath || sender?.isDestroyed()) return null;
  const headingStart = snapshot?.headingStart;
  let heading: GpuOverlaySnapshot["heading"];
  if (snapshot?.showMap && snapshot.movement && headingStart !== undefined) {
    const columns = await mediaHeadingColumns(source, revision).catch(error => {
      console.warn("[export-gpu] DJI heading unavailable", error);
      return null;
    });
    if (columns?.times.length) {
      const gps = snapshot.movement.footprintTimestamps;
      const first = Math.min(options.start, gps[0] ?? options.start) - headingStart;
      const last = Math.max(options.end, gps[gps.length - 1] ?? options.end) - headingStart;
      const left = sortedBound(columns.times, first - 250);
      const right = Math.min(columns.times.length, sortedBound(columns.times, last + 250) + 1);
      heading = {times: columns.times.slice(left, right), headings: columns.headings.slice(left, right), start: headingStart};
    }
  }
  signal.throwIfAborted();
  const destination = /\.mp4$/i.test(selection.filePath) ? selection.filePath : `${selection.filePath}.mp4`;
  const started = performance.now();
  let sampledPeakKiB = 0;
  let overlayProcessId: number | undefined;
  let overlaySampledPeakKiB = 0;
  let privatePeakKiB: number | undefined;
  let overlayPrivatePeakKiB: number | undefined;
  const sampleWorkingSet = () => {
    let total = 0;
    let privateTotal = 0;
    let completePrivateSample = true;
    for (const process of app.getAppMetrics()) {
      const {workingSetSize, privateBytes} = process.memory;
      if (["Browser", "Tab", "GPU"].includes(process.type)) {
        total += workingSetSize;
        if (privateBytes === undefined) completePrivateSample = false;
        else privateTotal += privateBytes;
      }
      if (process.pid === overlayProcessId) {
        overlaySampledPeakKiB = Math.max(overlaySampledPeakKiB, workingSetSize);
        if (privateBytes !== undefined) overlayPrivatePeakKiB = Math.max(overlayPrivatePeakKiB ?? 0, privateBytes);
      }
    }
    sampledPeakKiB = Math.max(sampledPeakKiB, total);
    if (completePrivateSample) privatePeakKiB = Math.max(privatePeakKiB ?? 0, privateTotal);
  };
  sampleWorkingSet();
  const baselineKiB = sampledPeakKiB;
  const privateBaselineKiB = privatePeakKiB;
  const overlayTop = gpuOverlayTop(options.height, snapshot?.showMap === true);
  const overlayHeight = options.height - overlayTop;
  const displayHeight = screen.getPrimaryDisplay().size.height;
  const batchMap = snapshot?.showMap && snapshot.visibility.trajectory && plan.totalFrames > 1;
  const preferFour = useAmf && batchMap && plan.totalFrames >= 4 && options.width <= 1920 && options.height <= 1080;
  const requestedRows = diagnostic?.textureRows ?? (
    preferFour ? 4 : batchMap && overlayHeight * 2 <= displayHeight ? 2 : 1
  );
  const {surface, textureRows} = snapshot
    ? createGpuOverlaySurface(options.width, overlayHeight, requestedRows, diagnostic?.textureRows === undefined)
    : {surface: null, textureRows: 1};
  const memorySampler = setInterval(sampleWorkingSet, 250);
  memorySampler.unref();
  let job: GpuExportJob | undefined;
  let encoding: Promise<void> | undefined;
  let lastTexture: Electron.OffscreenSharedTexture | null = null;
  const abort = () => {
    if (job) void job.cancel().catch(console.warn);
  };
  signal.addEventListener("abort", abort, {once: true});
  try {
    const contents = surface?.window.webContents;
    if (surface && contents) {
      await loadGpuOverlay(surface.window);
      signal.throwIfAborted();
      overlayProcessId = contents.getOSProcessId();
      contents.send("export:gpu-overlay-start", {snapshot: {...snapshot, heading}, width: options.width, height: options.height, top: overlayTop,
        start: options.start, fps: options.fps, frames: plan.totalFrames, reuseFrames: textureRows === 1, textureRows});
      snapshot = null;
    }
    job = new GpuExportJob(executable, ffmpeg, request.sourcePath, destination, options.fps, plan.totalFrames,
      request.offsetSeconds, options.bitrate, !surface, useAmf ? options.fps : undefined,
      source.tracks.some(track => track.kind === "audio"));
    const encoder = job;
    const captureFailure = new AbortController();
    const captureSignal = AbortSignal.any([signal, captureFailure.signal]);
    const setupMs = performance.now() - started;
    let renderMs = 0, encodeMs = 0, encoderWaitMs = 0;
    let lastProgress = 0;
    for (let frame = 0; frame < plan.totalFrames; frame += textureRows) {
      const frameStarted = performance.now();
      const draw = textureRows > 1 ? "drawBatch" : "drawIndex";
      const captured = surface ? await surface.frame(`window.replayGpuOverlay.${draw}(${frame})`, captureSignal)
        .catch((cause: unknown) => {
          captureSignal.throwIfAborted();
          const detail = cause instanceof Error ? cause.message : String(cause);
          const seconds = (frame / options.fps).toFixed(3);
          throw new Error(`GPU 叠层第 ${frame + 1} 帧渲染失败（${seconds} 秒）。${detail}`, {cause});
        }) : null;
      if (surface) renderMs += performance.now() - frameStarted;
      try {
        if (encoding) {
          const waitStarted = performance.now();
          await encoding;
          encoderWaitMs += performance.now() - waitStarted;
        }
        signal.throwIfAborted();
      } catch (error) {
        if (captured !== "reuse") captured?.release();
        throw error;
      }
      if (captured !== "reuse") {
        lastTexture?.release();
        lastTexture = captured;
      } else if (!lastTexture) {
        throw new Error("无法复用 GPU 叠层：前一帧没有共享纹理");
      }
      const texture = lastTexture;
      encoding = (async () => {
        const encodeStarted = performance.now();
        const handle = captured === "reuse" ? "reuse" : texture ? windowsTextureHandle(texture) : 0n;
        const end = Math.min(frame + textureRows, plan.totalFrames);
        await encoder.writeBatch(handle, overlayTop, textureRows, end - frame);
        // A batch's last acknowledgement follows the GPU read of its final band.
        // Give the capturer its buffer back even if the next batch is still painting.
        if (textureRows > 1 && texture) {
          texture.release();
          lastTexture = null;
        }
        encodeMs += performance.now() - encodeStarted;
        const now = performance.now();
        if (sender && !sender.isDestroyed() && (now - lastProgress >= 250 || end === plan.totalFrames)) {
          sender.send("export:gpu-progress", id, end / plan.totalFrames);
          lastProgress = now;
        }
      })();
      // A failed encoder must also wake a capture waiting on the renderer.
      void encoding.catch(error => captureFailure.abort(error));
    }
    const drainStarted = performance.now();
    await encoding;
    encoderWaitMs += performance.now() - drainStarted;
    signal.throwIfAborted();
    sampleWorkingSet();
    lastTexture?.release();
    lastTexture = null;
    const rendererStatsPromise = surface?.readStats().finally(() => surface.close());
    const finalizeStarted = performance.now();
    const filename = await job.finish();
    const finalizeMs = performance.now() - finalizeStarted;
    const rendererStats = await rendererStatsPromise;
    sampleWorkingSet();
    const elapsedMs = performance.now() - started;
    console.info(`[export-gpu] complete frames=${plan.totalFrames} elapsed_ms=${Math.round(elapsedMs)} setup_ms=${Math.round(setupMs)} render_ms=${Math.round(renderMs)} encode_ms=${Math.round(encodeMs)} encoder_wait_ms=${Math.round(encoderWaitMs)} finalize_ms=${Math.round(finalizeMs)}`);
    console.info("[export-gpu] memory", JSON.stringify({electronWorkingSetBaselineKiB: baselineKiB,
      electronSampledPeakWorkingSetKiB: sampledPeakKiB,
      electronPrivateBaselineKiB: privateBaselineKiB,
      electronSampledPeakPrivateKiB: privatePeakKiB,
      overlayRendererSampledPeakWorkingSetKiB: overlayProcessId ? overlaySampledPeakKiB : undefined,
      overlayRendererSampledPeakPrivateKiB: overlayPrivatePeakKiB,
      headingSamples: heading?.times.length ?? 0, renderer: rendererStats, capture: surface?.timings, encoder: job.stats}));
    return {path: filename, videoBitsPerSecond: job.stats?.videoFileBitsPerSecond,
      encoder: useAmf ? "amf" as const : "media-foundation" as const};
  } finally {
    clearInterval(memorySampler);
    signal.removeEventListener("abort", abort);
    try { await job?.cancel(); }
    finally {
      await encoding?.catch(() => {});
      lastTexture?.release();
      surface?.close();
    }
  }
}

ipcMain.handle("export:gpu-run", (event, id: string, options: OfflineExportOptions,
  request: CompositeExportRequest, snapshot: GpuOverlayRequest | null) => {
  const owner = event.sender.id;
  if (gpuExports.has(owner) || offlineExports.active) throw new Error("已有导出正在运行。");
  const controller = new AbortController();
  const done = runGpuExport(event.sender, id, options, request, snapshot, controller.signal);
  gpuExports.set(owner, {id, controller, done});
  return done.finally(() => { gpuExports.delete(owner); });
});
ipcMain.handle("export:gpu-cancel", (event, id: string) => {
  const job = gpuExports.get(event.sender.id);
  if (job?.id === id) job.controller.abort();
});
const exportScheduling = new Map<number, {id: string; restore: () => void}>();

function keepExportRendererActive<T extends {id: string}>(contents: WebContents, session: T): T {
  const wasThrottled = contents.getBackgroundThrottling();
  const restore = exportScheduling.get(contents.id)?.restore ?? (() => {
    if (!contents.isDestroyed()) contents.setBackgroundThrottling(wasThrottled);
  });
  contents.setBackgroundThrottling(false);
  exportScheduling.set(contents.id, {id: session.id, restore});
  return session;
}

function restoreExportScheduling(owner: number, id?: string) {
  const entry = exportScheduling.get(owner);
  if (!entry || (id !== undefined && entry.id !== id)) return;
  exportScheduling.delete(owner);
  entry.restore();
}

let offlineEncoder: Promise<string | null> | null = null;
const getOfflineEncoder = () => offlineEncoder ??= findTransparentVideoEncoder();
async function prepareOfflineEncoder(options: OfflineExportOptions, composite?: CompositeExportRequest): Promise<{
  encoder: string; composite?: Omit<VideoCompositeInput, "durationSeconds">;
}> {
  const plan = new OfflineFramePlan(options);
  if (!composite) {
    const encoder = await getOfflineEncoder();
    if (!encoder) throw new Error("未找到支持透明 VP9 的 FFmpeg。");
    return {encoder};
  }
  const {sourcePath, offsetSeconds, codec} = composite;
  if (codec !== "h264" && codec !== "hevc") throw new Error("不支持此 MP4 编码格式。");
  if (!openedMediaPaths.has(sourcePath)) throw new Error("请先载入要合成的原视频。");
  if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0 || plan.segmentCount !== 1
    || (options.crf !== undefined && options.crf > 51)) throw new Error("合成导出参数无效。");
  const {source} = await probeAlignedMedia(sourcePath);
  const sourceDuration = compositeSourceDuration(source);
  if (sourceDuration === null || offsetSeconds + (options.end - options.start) / 1000 > sourceDuration + .001) {
    throw new Error("导出区间超出原视频范围。");
  }
  const hardwareQuality = composite.hardwareQuality;
  const canUseQuality = options.crf === undefined || (hardwareQuality !== undefined && Number.isInteger(hardwareQuality)
    && hardwareQuality >= 1 && hardwareQuality <= 100);
  if (composite.preferHardware === true && canUseQuality) {
    const quality = options.crf === undefined ? undefined : hardwareQuality;
    const encoder = await findHardwareCompositeEncoder(codec, options, quality, plan.totalFrames);
    if (encoder) return {encoder: encoder.executable, composite: {sourcePath, offsetSeconds, codec, overlayAtlas: compositeOverlayAtlas(options.width, options.height), hardware: encoder.backend, hardwareQuality: quality}};
  }
  const encoder = await findCompositeVideoEncoder(codec);
  if (!encoder) throw new Error(`未找到支持 ${codec === "h264" ? "H.264" : "H.265"} 与 AAC 的 FFmpeg。`);
  return {encoder, composite: {sourcePath, offsetSeconds, codec, overlayAtlas: compositeOverlayAtlas(options.width, options.height)}};
}
ipcMain.handle("export:offline-begin", async (event, options: OfflineExportOptions, composite?: CompositeExportRequest) => {
  if (gpuExports.has(event.sender.id)) throw new Error("已有 GPU 导出正在运行。");
  const prepared = await prepareOfflineEncoder(options, composite);
  if (event.sender.isDestroyed()) return null;
  const result = await dialog.showSaveDialog(composite
    ? {title: "导出合成 MP4", defaultPath: `${path.parse(composite.sourcePath).name}-成片.mp4`, filters: [{name: "MP4", extensions: ["mp4"]}]}
    : {title: "导出透明 WebM", defaultPath: "轨迹叠加.webm", filters: [{name: "WebM", extensions: ["webm"]}]});
  if (result.canceled || !result.filePath || event.sender.isDestroyed()) return null;
  const session = offlineExports.begin(event.sender.id, options, result.filePath, prepared.encoder, false, prepared.composite);
  return keepExportRendererActive(event.sender, session);
});
ipcMain.handle("export:offline-frame", (event, id: string, segment: number, frame: number, rgba: Uint8Array) => offlineExports.write(event.sender.id, id, segment, frame, rgba));
ipcMain.handle("export:estimate-begin", async (event, options: OfflineExportOptions, composite?: CompositeExportRequest) => {
  if (gpuExports.has(event.sender.id)) throw new Error("已有 GPU 导出正在运行。");
  const prepared = await prepareOfflineEncoder(options, composite);
  if (event.sender.isDestroyed()) return null;
  const session = offlineExports.beginEstimate(event.sender.id, options, prepared.encoder, prepared.composite);
  return keepExportRendererActive(event.sender, session);
});
ipcMain.handle("export:offline-segment", (event, id: string, segment: number) => offlineExports.finishSegment(event.sender.id, id, segment));
ipcMain.handle("export:offline-complete", (event, id: string) => {
  const paths = offlineExports.complete(event.sender.id, id);
  restoreExportScheduling(event.sender.id, id);
  return paths;
});
ipcMain.handle("export:offline-cancel", async (event, id: string) => {
  const owner = event.sender.id;
  try { await offlineExports.cancel(owner, id); }
  finally { restoreExportScheduling(owner, id); }
});
app.on("web-contents-created", (_event, contents) => {
  const owner = contents.id;
  const cancel = () => {
    gpuExports.get(owner)?.controller.abort();
    void offlineExports.cancelOwner(owner);
    restoreExportScheduling(owner);
  };
  contents.once("destroyed", cancel);
  contents.on("console-message", ({message}) => {
    if (/^\[offline-export\] failed stage=(map-init|map-resource|roads|buildings|basemap|terrain|annotations|other) frame=-?\d+ seconds=\d+\.\d{3}$/.test(message)) {
      console.error(message);
    }
    if (/^\[offline-export\] complete frames=\d+ elapsed_ms=\d+ render_ms=\d+ readback_ms=\d+ write_ms=\d+ finalize_ms=\d+$/.test(message)) console.info(message);
  });
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit") console.error("Renderer exited", details.reason, details.exitCode);
    cancel();
  });
  contents.on("did-start-navigation", (_navigation, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) cancel(); });
});
app.on("child-process-gone", (_event, details) => {
  if (details.type === "GPU" && details.reason !== "clean-exit") console.error("GPU process exited", details.reason, details.exitCode);
});
app.setName("ReplayMod Reality");
process.title = "ReplayMod Reality";

const { platform, env } = process;
const home = app.getPath("home");
const appData = app.getPath("appData");
const paths = storagePaths(platform, home, appData, env);
mkdirSync(paths.data, { recursive: true, mode: 0o700 });
app.setPath("userData", paths.data);
if (!app.requestSingleInstanceLock()) process.exit(0);

const storage = new AppStorage(platform, home, appData, env);
const localSpeech = new LocalSpeech(app.getAppPath(),process.resourcesPath,app.isPackaged,storage.paths.localSpeech);
ipcMain.handle("speech:status",()=>localSpeech.status());
ipcMain.handle("speech:download",(event,id:string)=>localSpeech.download(id,update=>{if(!event.sender.isDestroyed())event.sender.send("speech:progress",update);}));
ipcMain.handle("speech:select",(_event,role:"asr"|"aligner",id:string)=>localSpeech.select(role,id));
ipcMain.handle("speech:folder",async()=>{const result=await dialog.showOpenDialog({title:"选择已下载的 Qwen3 模型文件夹",properties:["openDirectory"]});return result.canceled||!result.filePaths[0]?null:localSpeech.register(result.filePaths[0]);});
ipcMain.handle("speech:open-directory",async()=>{await mkdir(localSpeech.modelDirectory,{recursive:true});const error=await shell.openPath(localSpeech.modelDirectory);if(error)throw new Error(error);});
app.setPath("sessionData", paths.session);
app.commandLine.appendSwitch("disable-http-cache");

const existingArchive = storage.archive.read();
let userArchive: UserArchive = existingArchive ? {
  ...existingArchive,
  settings: storage.settings.validate(existingArchive.settings),
} : {
  ...defaultUserArchive(storage.settings.read()),
  workspace: storage.state.readSync<Record<string, unknown>>("workspace") ?? {},
  lastDatasetSource: storage.state.readSync("last-dataset-source") ?? undefined,
  lastMedia: storage.state.readSync("last-media") ?? undefined,
  migrations: {legacyImportedAt:new Date().toISOString()},
};
if (!existingArchive) storage.archive.write(userArchive);
const resources = storage.openResourceCache(userArchive.settings.cacheLimitMB);
const updateUserArchive = (change: (current: UserArchive) => UserArchive) => {
  const next = change(userArchive);
  storage.archive.write(next);
  userArchive = next;
};
type OpenDialogKind = "location" | "media" | "audio" | "annotations" | "speech-models";
const nativeShowOpenDialog = dialog.showOpenDialog.bind(dialog);
const openFileDialog = async (kind: OpenDialogKind, options: OpenDialogOptions) => {
  const previousDirectory = userArchive.lastOpenDirectories?.[kind];
  const result = await nativeShowOpenDialog({
    ...options,
    ...(previousDirectory ? { defaultPath: previousDirectory } : {}),
  });
  const selectedPath = result.filePaths[0];
  if (!result.canceled && selectedPath) {
    const directory = options.properties?.includes("openDirectory") ? selectedPath : path.dirname(selectedPath);
    updateUserArchive(current => ({
      ...current,
      lastOpenDirectories: { ...current.lastOpenDirectories, [kind]: directory },
    }));
  }
  return result;
};
const inferOpenDialogKind = (options: OpenDialogOptions): OpenDialogKind => {
  if (options.properties?.includes("openDirectory")) return "speech-models";
  const extensions = options.filters?.flatMap(filter => filter.extensions.map(extension => extension.toLowerCase())) ?? [];
  if (extensions.includes("kml")) return "annotations";
  if (extensions.some(extension => ["m4a", "mp3", "wav", "flac", "ogg", "aac"].includes(extension))) return "audio";
  if (extensions.includes("csv")) return "location";
  return "media";
};
(dialog as any).showOpenDialog = (options: OpenDialogOptions) => openFileDialog(inferOpenDialogKind(options), options);
app.on("second-instance", () => {
  const window = BrowserWindow.getAllWindows()[0];
  if (!window) {
    if (app.isReady()) createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.focus();
});
ipcMain.on("storage:bootstrap", event => {
  const offscreen = event.sender.isOffscreen();
  event.returnValue = { state: offscreen ? {} : userArchive.workspace, directory: storage.paths.cache,
    settings: userArchive.settings, gpuExportAvailable: !offscreen && gpuExportAvailable(),
    amfGpuExportAvailable: !offscreen && amfGpuExportAvailable(), timelineFrameGrid: true };
});
ipcMain.on("settings:save", (event, value: unknown) => {
  try {
    const settings=storage.settings.validate(value);
    const previousLimit = userArchive.settings.cacheLimitMB;
    updateUserArchive(current=>({...current,settings}));
    if (settings.cacheLimitMB !== previousLimit) {
      void resources.setLimit(settings.cacheLimitMB * 1024 * 1024).catch(console.warn);
    }
    event.returnValue = null;
  } catch { event.returnValue = "配置保存失败，请检查配置格式及应用数据目录权限。"; }
});
ipcMain.handle("workspace:save", (_event, state: Record<string, unknown>) => {
  try {
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error("缓存状态无效");
    updateUserArchive(current=>({...current,workspace:state}));
    return null;
  } catch (error) { return String(error); }
});
ipcMain.handle("cache:open", () => shell.openPath(storage.paths.cache));
ipcMain.handle("cache:usage", () => resources.usage());

const buildingCachePrefix = (source: string) => {
  if (typeof source !== "string" || source.length > 64 * 1024) throw new Error("建筑数据源无效");
  return createHash("sha256").update(source).digest("hex") + "-";
};
ipcMain.handle("cache:buildings-list", (_event, source: string) =>
  resources.recentKeys("buildings", buildingCachePrefix(source), userArchive.settings.buildingCacheLimitMB * 1024 * 1024));
ipcMain.handle("cache:buildings-read", (_event, source: string, key: string) => {
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) throw new Error("建筑缓存键无效");
  return resources.read<string>("buildings", buildingCachePrefix(source) + key);
});
ipcMain.handle("cache:buildings-write", (_event, source: string, batch: string) => {
  if (typeof batch !== "string" || Buffer.byteLength(batch) > 1024 * 1024) throw new Error("建筑缓存批次无效");
  const key = buildingCachePrefix(source) + createHash("sha256").update(batch).digest("hex");
  return resources.write("buildings", key, batch);
});
const mapResources = new MapResources(resources, (url, options) => net.fetch(url, options),
  process.env.REPLAYMOD_PERFORMANCE_DEBUG === "1" ? timing => console.info("[map-download]", JSON.stringify(timing)) : undefined);
const mapConsumers = new Map<string, AbortController>();
const timelineSessions = new Map<string, NativeTimelineMetrics>();
const footprintSessions = new Map<number, { id: number; native: NativeFootprintLod }>();

app.on("web-contents-created", (_event, contents) => {
  const owner = contents.id;
  const prefix = owner + ":";
  contents.once("destroyed", () => {
    footprintSessions.get(owner)?.native.close();
    footprintSessions.delete(owner);
    for (const [key, native] of timelineSessions) {
      if (key.startsWith(prefix)) { native.close(); timelineSessions.delete(key); }
    }
    for (const [key, controller] of mapConsumers) {
      if (key.startsWith(prefix)) { controller.abort(); mapConsumers.delete(key); }
    }
  });
});

ipcMain.handle(FOOTPRINT_LOD_CHANNEL, async (event, id: number, view: FootprintLodView, samples?: FootprintLodSamples) => {
  const owner = event.sender.id;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid footprint session");
  let session = footprintSessions.get(owner);
  if (samples) {
    const native = new NativeFootprintLod(nativeCoreExecutable, samples);
    session?.native.close();
    session = {id, native};
    footprintSessions.set(owner, session);
  }
  if (!session || session.id !== id) throw new Error("Footprint session closed");
  try {
    return await session.native.evaluate(view);
  } catch (error) {
    session.native.close();
    if (footprintSessions.get(owner) === session) footprintSessions.delete(owner);
    throw error;
  }
});

ipcMain.on(CLOSE_FOOTPRINT_LOD_CHANNEL, (event, id: number) => {
  const owner = event.sender.id;
  const session = footprintSessions.get(owner);
  if (session?.id !== id) return;
  session.native.close();
  footprintSessions.delete(owner);
});

ipcMain.handle("trajectory:columns", (_event, query: TrajectoryColumnQuery) =>
  query.kind === "select" && "datasetId" in query
    ? nativeDatasets.select(query.datasetId, query.start, query.duration)
    : processNativeTrajectoryColumns(nativeCoreExecutable, query));

ipcMain.handle("dataset:timeline", (_event, id: number, query: TimelineMetricQuery) => nativeDatasets.timeline(id, query));
ipcMain.handle("dataset:footprint", (_event, id: number, view: FootprintLodView, excluded?: readonly (readonly [number, number])[]) =>
  nativeDatasets.footprint(id, view, excluded));
ipcMain.on("dataset:release", (_event, id: number) => {
  void nativeDatasets.release(id).catch(console.warn);
});

ipcMain.handle("timeline:metrics", async (event, id: number, query: TimelineMetricQuery, samples?: TimelineMetricDataset) => {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid timeline session ID");
  const key = event.sender.id + ":" + id;
  let session = timelineSessions.get(key);
  if (samples) {
    const next = new NativeTimelineMetrics(nativeCoreExecutable, samples);
    session?.close();
    session = next;
    timelineSessions.set(key, session);
  }
  if (!session) throw new Error("Native timeline session closed");
  try {
    return await session.query(query);
  } catch (error) {
    if (timelineSessions.get(key) === session) {
      timelineSessions.delete(key);
      session.close();
    }
    throw error;
  }
});
ipcMain.on("timeline:close-metrics", (event, id: number) => {
  const key = event.sender.id + ":" + id;
  timelineSessions.get(key)?.close();
  timelineSessions.delete(key);
});

const flightJobs = new Map<number, {id: string; controller: AbortController}>();
async function runFlightJob<T>(sender: Electron.WebContents, id: string, run: (signal: AbortSignal) => Promise<T>, cancelled: T) {
  const owner = sender.id;
  if (typeof id !== "string" || id.length !== 36) throw new Error("Invalid flight request ID");
  flightJobs.get(owner)?.controller.abort();
  const controller = new AbortController();
  const job = {id, controller};
  flightJobs.set(owner, job);
  const abort = () => controller.abort();
  sender.once("destroyed", abort);
  try {
    return await run(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) return cancelled;
    throw error;
  } finally {
    sender.removeListener("destroyed", abort);
    if (flightJobs.get(owner) === job) flightJobs.delete(owner);
  }
}

ipcMain.handle("flights:detect", (event, id: string, coordinates: Float64Array, timestamps: Float64Array,
    altitudes: Float64Array, ground: Float64Array, threshold: number) => runFlightJob(event.sender, id, signal =>
  detectNativeFlights(nativeCoreExecutable, coordinates, timestamps, altitudes, ground, threshold, undefined, signal), new Uint8Array()));
const NATIVE_FLIGHT_GROUND_KEY = "native-ground-last";
ipcMain.handle("flights:ground-begin", (_event, dataset: number, session: number, resume?: FlightGroundResume) => {
  if (!resume?.pointCount) return nativeDatasets.beginFlightGround(dataset, session, 0, 0, 0, "");
  const {pointCount, datasetStartTime, throughTimestamp, updatedAt} = resume;
  const begin = (file: string) => nativeDatasets.beginFlightGround(dataset, session, pointCount,
    datasetStartTime, throughTimestamp, file);
  if (resume.nativeGround) return resources.useNativeFile("screening", NATIVE_FLIGHT_GROUND_KEY, begin);
  const key = "legacy-dem-" + createHash("sha256")
    .update(JSON.stringify([pointCount, datasetStartTime, throughTimestamp, updatedAt])).digest("hex");
  return resources.useRawFile("screening", key, async () => {
    await screeningMigration;
    const legacy = await resources.read<FlightScreeningCache>("screening", SCREENING_KEY)
      ?? (await readConfirmedFlights()).screening;
    if (!legacy || legacy.pointCount !== pointCount || legacy.datasetStartTime !== datasetStartTime ||
      legacy.throughTimestamp !== throughTimestamp || legacy.updatedAt !== updatedAt ||
      legacy.groundElevations?.length !== pointCount) {
      throw new Error("识别缓存与当前轨迹不匹配，请全量重新识别。");
    }
    return encodeFlightGroundSnapshot(datasetStartTime, throughTimestamp, legacy.groundElevations);
  }, begin);
});
ipcMain.handle("flights:ground-day", (event, requestId: string, dataset: number, session: number,
  end: number, zoom: number, tileUrl: string) => runFlightJob(event.sender, requestId, async signal => {
    const tiles = await nativeDatasets.planFlightGround(dataset, session, end, zoom);
    const stop = new AbortController();
    const batchSignal = AbortSignal.any([signal, stop.signal]);
    let nextIndex = 0;
    const workers = Array.from({length: Math.min(4, tiles.length / 2)}, async () => {
      while (nextIndex < tiles.length / 2) {
        batchSignal.throwIfAborted();
        const index = nextIndex++;
        const url = tileUrl.replace("{z}", String(zoom)).replace("{x}", String(tiles[2 * index]))
          .replace("{y}", String(tiles[2 * index + 1]));
        await mapResources.useFlightTerrainTile(url, batchSignal, filename =>
          nativeDatasets.sampleFlightGround(dataset, session, index, filename));
      }
    });
    try {
      await Promise.all(workers);
    } catch (error) {
      stop.abort();
      await Promise.allSettled(workers);
      throw error;
    }
  }, undefined));
ipcMain.handle("flights:ground-checkpoint", (_event, dataset: number, session: number) =>
  resources.useNativeFile("screening", NATIVE_FLIGHT_GROUND_KEY, file => nativeDatasets.checkpointFlightGround(dataset, session, file)));
ipcMain.handle("flights:ground-classify", (event, id: string, dataset: number, session: number, watermark: number, threshold: number) =>
  runFlightJob<Uint8Array<ArrayBufferLike>>(event.sender, id, signal => nativeDatasets.classifyFlightGround(dataset, session, watermark, threshold, signal), new Uint8Array()));
ipcMain.on("flights:cancel-detection", (event, id: string) => {
  const job = flightJobs.get(event.sender.id);
  if (job?.id === id) job.controller.abort();
});

ipcMain.handle("cache:map", async (event, rawUrl: string, requestId?: string) => {
  if (requestId === undefined) return mapResources.load(rawUrl);
  if (typeof requestId !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) throw new Error("地图请求编号无效");
  const key = event.sender.id + ":" + requestId;
  if (mapConsumers.has(key)) throw new Error("地图请求编号重复");
  const controller = new AbortController();
  mapConsumers.set(key, controller);
  try { return await mapResources.load(rawUrl, false, controller.signal); }
  catch (error) {
    // The renderer checks its signal before consuming bytes. A normal pan
    // cancellation should not become an Electron IPC error in the main log.
    if (controller.signal.aborted) return new Uint8Array();
    throw error;
  }
  finally { mapConsumers.delete(key); }
});
ipcMain.on("cache:map-cancel", (event, requestId: string) => {
  mapConsumers.get(event.sender.id + ":" + requestId)?.abort();
});
// 固定拉取 OurAirports 全量机场 CSV（Public Domain）。成功后写入地图磁盘
// 缓存，离线或请求失败时回退缓存；force 用于用户手动更新。内置临时表在
// 渲染进程，这里只负责在线全量数据。
ipcMain.handle("data:airports", async (_event, force = false) => {
  const saved = await resources.read<{ at: number; data: Uint8Array }>("maps", AIRPORTS_CACHE_KEY);
  if (saved && !force && Date.now() - saved.at < 30 * 86400_000) {
    if (!userArchive.services.airportsUpdatedAt) {
      updateUserArchive(current=>({...current,services:{...current.services,airportsUpdatedAt:new Date(saved.at).toISOString()}}));
    }
    return new TextDecoder().decode(saved.data);
  }
  try {
    const response = await net.fetch(AIRPORTS_URL);
    if (!response.ok) throw new Error(`机场数据请求失败 (${response.status})`);
    const data = new Uint8Array(await response.arrayBuffer());
    if (data.byteLength <= 32 * 1024 * 1024) {
      await resources.write("maps", AIRPORTS_CACHE_KEY, { at: Date.now(), data }).catch(console.warn);
    }
    updateUserArchive(current=>({...current,services:{...current.services,airportsUpdatedAt:new Date().toISOString()}}));
    return new TextDecoder().decode(data);
  } catch (error) {
    if (saved) return new TextDecoder().decode(saved.data);
    throw error;
  }
});

// 随用随拉单个机场的中文名（Wikidata，CC0）。仅当界面显示到缺少内置中文名
// 的机场时才请求，一个 ICAO 一条缓存，绝不批量拉取。查无结果做短期负缓存，
// 网络错误不缓存并抛出，由界面静默回退英文名。
const AIRPORT_ZH_TTL_MS = 30 * 86400_000;
const AIRPORT_ZH_NEGATIVE_TTL_MS = 7 * 86400_000;
ipcMain.handle("data:airport-name-zh", async (_event, icao: string) => {
  const code = typeof icao === "string" ? icao.toUpperCase() : "";
  const url = buildAirportNameZhQueryUrl(code);
  const key = `airport-zh-${code.toLowerCase()}`;
  const saved = await resources.read<{ at: number; name: string | null }>("maps", key);
  if (saved) {
    const ttl = saved.name === null ? AIRPORT_ZH_NEGATIVE_TTL_MS : AIRPORT_ZH_TTL_MS;
    if (Date.now() - saved.at < ttl) return saved.name;
  }
  try {
    const response = await net.fetch(url, {
      headers: { Accept: "text/csv", "User-Agent": "replaymod-reality" },
    });
    if (!response.ok) throw new Error(`机场中文名请求失败 (${response.status})`);
    const name = pickChineseNameFromCsv(await response.text());
    await resources.write("maps", key, { at: Date.now(), name }).catch(console.warn);
    return name;
  } catch (error) {
    if (saved) return saved.name;
    throw error;
  }
});

const openedMediaPaths = new Set<string>();

const firstExistingPath = async (candidates: readonly string[]) => {
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Continue through platform and development/install locations.
    }
  }
  return null;
};


interface CsvPair {
  readonly mainFilePath: string;
  readonly photoFilePath: string | null;
}

const rememberDatasetSource = (mainFilePath: string, photoFilePath: string | null, key: string) => {
  const current = userArchive.lastDatasetSource;
  if (current?.mainFilePath === mainFilePath && current.photoFilePath === photoFilePath && userArchive.lastDatasetCacheKey === key) return;
  updateUserArchive(archive => ({ ...archive, lastDatasetSource: {mainFilePath, photoFilePath}, lastDatasetCacheKey: key }));
};

const isPhotoDataFile = (filePath: string) =>
  path.basename(filePath).toLowerCase().includes("photo");

const pendingDatasetSnapshots = new Map<string, Promise<PointDataset>>();

const readLocationCsvSnapshot = async (
  mainFilePath: string,
  photoFilePath: string | null = null,
): Promise<{dataset:PointDataset;key:string}> => {
  const signature = ["point-parser-v2-accuracy-100m", ...await Promise.all([mainFilePath, photoFilePath].map(async file => {
    if (!file) return null;
    const info = await stat(file);
    return [file, info.size, info.mtimeMs];
  }))];
  const key = "native-" + createHash("sha256").update("native-dataset-v1:").update(JSON.stringify(signature)).digest("hex");
  const pending = pendingDatasetSnapshots.get(key);
  if (pending) return {dataset: await pending, key};
  const load = resources.useNativeFile("snapshots", key, file => nativeDatasets.import(mainFilePath, photoFilePath, file));
  pendingDatasetSnapshots.set(key, load);
  try {
    return {dataset: await load, key};
  } finally {
    pendingDatasetSnapshots.delete(key);
  }
};

// Only explicit activation updates the persistent application selection.
// Background slicing, filtering and verification can read snapshots independently.
const activateLocationCsv = async (mainFilePath:string,photoFilePath:string|null=null):Promise<PointDataset> => {
  const {dataset,key}=await readLocationCsvSnapshot(mainFilePath,photoFilePath);
  rememberDatasetSource(mainFilePath,photoFilePath,key);
  return dataset;
};

const findCsvPairInDirectory = async (
  directory: string,
): Promise<CsvPair | null> => {
  const entries = await readdir(directory, { withFileTypes: true });
  const csvFiles: { filePath: string; modifiedAt: number }[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".csv") {
      continue;
    }

    const filePath = path.join(directory, entry.name);
    const fileStats = await stat(filePath);
    csvFiles.push({
      filePath,
      modifiedAt: fileStats.mtimeMs,
    });
  }

  const mainFiles = csvFiles
    .filter((file) => !isPhotoDataFile(file.filePath))
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
  const photoFiles = csvFiles
    .filter((file) => isPhotoDataFile(file.filePath))
    .sort((left, right) => right.modifiedAt - left.modifiedAt);
  const mainFilePath = mainFiles[0]?.filePath;

  return mainFilePath
    ? {
        mainFilePath,
        photoFilePath: photoFiles[0]?.filePath ?? null,
      }
    : null;
};

let defaultDatasetPromise: Promise<PointDataset | null> | null = null;

const latestDatasetSource = async (previous:CsvPair|undefined):Promise<CsvPair|null> => {
  if(previous) {
    try {const pair=await findCsvPairInDirectory(path.dirname(previous.mainFilePath));if(pair)return pair;}catch { /* Try the standard data directories next. */ }
  }
  const directories=[...new Set([
    path.resolve(process.cwd(),"../RawData/footprint"),path.resolve(process.cwd(),"RawData/footprint"),
    path.resolve(app.getAppPath(),"RawData/footprint"),path.resolve(path.dirname(app.getPath("exe")),"RawData/footprint"),
  ])];
  const candidates: {pair:CsvPair;modified:number}[]=[];
  for(const directory of directories) {
    try {const pair=await findCsvPairInDirectory(directory);if(pair)candidates.push({pair,modified:(await stat(pair.mainFilePath)).mtimeMs});}catch { /* Optional directory. */ }
  }
  candidates.sort((a,b)=>b.modified-a.modified);
  return candidates[0]?.pair ?? null;
};
const datasetLookup={exists:(file:string)=>access(file).then(()=>true,()=>false),latest:latestDatasetSource};
const findDefaultCsvPair = ():Promise<CsvPair|null> => resolveDatasetSource(userArchive.lastDatasetSource,datasetLookup);

ipcMain.handle(
  LOAD_DEFAULT_LOCATION_CSV_CHANNEL,
  (): Promise<PointDataset | null> => {
    defaultDatasetPromise ??= restoreDataset(userArchive.lastDatasetSource,userArchive.lastDatasetCacheKey,{
      ...datasetLookup,
      cached:async key=>{
        if (key.startsWith("native-")) {
          const source = userArchive.lastDatasetSource;
          const name = source ? [source.mainFilePath, source.photoFilePath].filter((file): file is string => !!file)
            .map(file => path.basename(file)).join(" + ") : "位置数据";
          return resources.useNativeFile("snapshots", key, file => nativeDatasets.import("", null, file, name)).catch(() => null);
        }
        const dataset = await resources.read<PointDataset>("snapshots",key);
        return dataset ? restorePointColumns(dataset) : null;
      },
      read:activateLocationCsv,
    }).finally(() => { defaultDatasetPromise = null; });

    return defaultDatasetPromise;
  },
);

ipcMain.handle(
  OPEN_LOCATION_CSV_CHANNEL,
  async (): Promise<PointDataset | null> => {
    const result = await openFileDialog("location", {
      title: "载入位置数据",
      properties: ["openFile"],
      filters: [
        {
          name: "CSV 位置数据",
          extensions: ["csv"],
        },
      ],
    });

    const selectedFilePath = result.filePaths[0];

    if (result.canceled || !selectedFilePath) {
      return null;
    }

    const directoryPair = await findCsvPairInDirectory(
      path.dirname(selectedFilePath),
    );

    if (isPhotoDataFile(selectedFilePath)) {
      return directoryPair
        ? activateLocationCsv(directoryPair.mainFilePath, selectedFilePath)
        : activateLocationCsv(selectedFilePath);
    }

    // The selected footprint file is authoritative. Previously this reused the
    // directory's newest main CSV, which made selecting the full table reopen a
    // newer Example_footprint.csv instead.
    return activateLocationCsv(
      selectedFilePath,
      directoryPair?.photoFilePath ?? null,
    );
  },
);

const confirmedFlightsPath = async (): Promise<string> => {
  const pair = await findDefaultCsvPair();
  if (!pair) throw new Error("未找到 RawData 轨迹数据目录。");
  const sourceDirectory = path.dirname(pair.mainFilePath);
  const rawDataDirectory = path.basename(sourceDirectory).toLowerCase() === "footprint"
    ? path.dirname(sourceDirectory)
    : sourceDirectory;
  const directory = path.join(rawDataDirectory, "flights");
  await mkdir(directory, { recursive: true });
  return path.join(directory, "confirmed-flights.json");
};

const readConfirmedFlights = async (): Promise<ConfirmedFlightsFile> => {
  if (userArchive.flights) return userArchive.flights;
  const target = await confirmedFlightsPath();
  try {
    const parsed = JSON.parse(await readFile(target, "utf8")) as ConfirmedFlightsFile;
    if (parsed.format !== "replaymod.confirmed-flights" || parsed.version !== 1 || !Array.isArray(parsed.flights)) {
      throw new Error("已确认航班文件格式无效。");
    }
    if (userArchive.flights) return userArchive.flights;
    updateUserArchive(current=>({...current,flights:parsed}));
    return parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { format: "replaymod.confirmed-flights", version: 1, updatedAt: new Date(0).toISOString(), flights: [] };
  }
};

const writeConfirmedFlights = (document: ConfirmedFlightsFile): string => {
  updateUserArchive(current=>({...current,flights:document}));
  return storage.paths.archive;
};

ipcMain.handle("flights:confirmed-list", async () => (await readConfirmedFlights()).flights);
let confirmedFlightSaveQueue: Promise<string> = Promise.resolve("");
ipcMain.handle("flights:confirm", async (_event, value: ConfirmedFlightRecord): Promise<string> => {
  if (!value || typeof value !== "object" || typeof value.id !== "string" || value.id.length > 200
    || !Number.isFinite(value.startTime) || !Number.isFinite(value.endTime)
    || !Array.isArray(value.departure?.coordinate) || !Array.isArray(value.arrival?.coordinate)) {
    throw new Error("航班确认数据无效。");
  }
  const save = confirmedFlightSaveQueue.catch(() => "").then(async () => {
    const current = await readConfirmedFlights();
    const flights = [...current.flights.filter(flight => flight.id !== value.id), value]
      .sort((a, b) => a.startTime - b.startTime);
    const document: ConfirmedFlightsFile = {
      format: "replaymod.confirmed-flights",
      version: 1,
      updatedAt: new Date().toISOString(),
      flights,
      screening: current.screening,
    };
    return writeConfirmedFlights(document);
  });
  confirmedFlightSaveQueue = save;
  return save;
});
ipcMain.handle("flights:delete-confirmed", async (_event, id: string): Promise<void> => {
  if (typeof id !== "string" || id.length === 0 || id.length > 200) throw new Error("航班标识无效。");
  const save = confirmedFlightSaveQueue.catch(() => "").then(async () => {
    const current = await readConfirmedFlights();
    const document: ConfirmedFlightsFile = {
      format: "replaymod.confirmed-flights",
      version: 1,
      updatedAt: new Date().toISOString(),
      flights: current.flights.filter(flight => flight.id !== id),
      screening: current.screening,
    };
    return writeConfirmedFlights(document);
  });
  confirmedFlightSaveQueue = save;
  await save;
});
const SCREENING_KEY = "last-run";
async function migrateScreeningCache() {
  const current = userArchive.flights;
  if (!current?.screening) return;
  const saved = await resources.read<FlightScreeningCache>("screening", SCREENING_KEY);
  if (!saved && !await resources.write("screening", SCREENING_KEY, current.screening)) return;
  if (userArchive.flights === current) {
    const { screening, ...flights } = current;
    writeConfirmedFlights(flights);
  }
}
const screeningMigration = migrateScreeningCache().catch(console.warn);
ipcMain.handle("flights:screening-cache", async () => {
  await screeningMigration;
  const saved = await resources.read<FlightScreeningCache>("screening", SCREENING_KEY);
  if (saved) return saved;
  // Some installations still have a standalone confirmed-flights.json.
  const { screening } = await readConfirmedFlights();
  if (screening) await migrateScreeningCache().catch(console.warn);
  return screening ?? null;
});
ipcMain.handle("flights:save-screening-cache", async (_event, cache: FlightScreeningCache): Promise<void> => {
  if (!cache || !Number.isFinite(cache.datasetStartTime) || !Number.isInteger(cache.pointCount)
    || cache.pointCount < 0 || !Number.isFinite(cache.throughTimestamp)
    || typeof cache.throughDay !== "string" || cache.pointCount > 20_000_000
    || (cache.nativeGround !== true && (!Array.isArray(cache.groundElevations) || cache.groundElevations.length !== cache.pointCount))) {
    throw new Error("飞行识别进度无效。");
  }
  const save = confirmedFlightSaveQueue.catch(() => "").then(async () => {
    await screeningMigration;
    await readConfirmedFlights();
    await migrateScreeningCache();
    await resources.write("screening", SCREENING_KEY, cache);
    return storage.paths.cache;
  });
  confirmedFlightSaveQueue = save;
  await save;
});

let alignmentProbe: {revision: string; source: Promise<MediaSource>} | undefined;
const mediaOrientation = new Map<string, Promise<OrientationSample[]>>();

function getMediaOrientation(source: MediaSource, revision: string): Promise<OrientationSample[]> {
  if (!source.isLikelyDji && !source.djiMetadataTrackIndexes.length) return Promise.resolve([]);
  const existing = mediaOrientation.get(revision);
  if (existing) return existing;
  const key = createHash("sha256").update(`dji-orientation-v1:${revision}`).digest("hex");
  const pending = (async () => {
    const cached = await resources.read<OrientationSample[]>("snapshots", key).catch(() => null);
    if (cached) return cached;
    if (shutdown.isQuitting()) return [];
    const roots = [path.resolve(process.cwd(), ".."), process.cwd(), app.getAppPath(), path.dirname(app.getPath("exe"))];
    const name = platform === "win32" ? "exiftool.exe" : "exiftool";
    const executable = await firstExistingPath([
      ...(app.isPackaged && platform === "win32" ? [path.join(process.resourcesPath, name)] : []),
      ...roots.map(root => path.join(root, ".tools", "exiftool", name)),
    ]);
    if (shutdown.isQuitting()) return [];
    const samples = await extractDjiOrientation(source.sourcePath, executable ?? name);
    if (!shutdown.isQuitting()) await resources.write("snapshots", key, samples).catch(console.warn);
    return samples;
  })();
  mediaOrientation.set(revision, pending);
  void pending.finally(() => {
    if (mediaOrientation.get(revision) === pending) mediaOrientation.delete(revision);
  }).catch(() => {});
  return pending;
}

async function waitMediaOrientation(source: MediaSource, revision: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let cancel: () => void = () => {};
  const aborted = new Promise<OrientationSample[]>(resolve => { cancel = () => resolve([]); });
  signal.addEventListener("abort", cancel, {once: true});
  try { return await Promise.race([getMediaOrientation(source, revision).catch(() => []), aborted]); }
  finally { signal.removeEventListener("abort", cancel); }
}

async function probeAlignedMedia(sourcePath: string) {
  const info = await stat(sourcePath);
  const revision = JSON.stringify([sourcePath, info.size, info.mtimeMs, info.ino]);
  if (alignmentProbe?.revision !== revision) {
    const source = probeMediaFile(sourcePath);
    alignmentProbe = {revision, source};
    void source.catch(() => { if (alignmentProbe?.source === source) alignmentProbe = undefined; });
  }
  const source = await alignmentProbe.source;
  const containerTime = source.creationTimeSeconds;
  const residualMs = userArchive.mediaClockAdjustments?.[sourcePath]?.find(record =>
    record.size === info.size && record.containerTime === containerTime)?.residualMs ?? 0;
  const aligned = containerTime === undefined ? source : {...source, creationTimeSeconds: alignedMediaStart(containerTime, residualMs / 1000)};
  return {source: aligned, info, revision, containerTime, residualMs};
}

async function mediaHeadingColumns(source: MediaSource, revision: string) {
  const samples = await getMediaOrientation(source, revision);
  const rows = samples.flatMap(({timeSeconds, quaternion: [w, x, y, z]}) => {
    const length = Math.hypot(w, x, y, z);
    if (!Number.isFinite(timeSeconds) || !Number.isFinite(length) || length <= 1e-8) return [];
    const yaw = Math.atan2(2 * (w * z + x * y), length * length - 2 * (y * y + z * z));
    return [{time: timeSeconds * 1000, heading: (yaw * 180 / Math.PI + 360) % 360}];
  }).sort((a, b) => a.time - b.time);
  return {
    times: Float64Array.from(rows, row => row.time),
    headings: Float64Array.from(rows, row => row.heading),
  };
}

ipcMain.handle("media:orientation-heading", async (_event, sourcePath: string) => {
  if (!openedMediaPaths.has(sourcePath)) throw new Error("请先载入该视频。");
  const {source, revision} = await probeAlignedMedia(sourcePath);
  return mediaHeadingColumns(source, revision);
});

ipcMain.handle("cache:media", async () => {
  let source = userArchive.lastMedia as MediaSource | undefined;
  if (!source) return null;
  try { await access(source.sourcePath); } catch { return null; }
  // Refresh timestamps: the file may have been aligned since the archive was saved.
  const restored = await probeAlignedMedia(source.sourcePath);
  source = restored.source;
  openedMediaPaths.add(source.sourcePath);
  void getMediaOrientation(source, restored.revision).catch(console.warn);
  return source;
});

ipcMain.handle(OPEN_MEDIA_CHANNEL, async (): Promise<MediaSource | null> => {
  const result = await openFileDialog("media", {
    title: "载入视频",
    properties: ["openFile"],
    filters: [{ name: "视频", extensions: ["mp4", "mov"] }],
  });
  const selectedFilePath = result.filePaths[0];

  if (result.canceled || !selectedFilePath) return null;
  openedMediaPaths.add(selectedFilePath);
  const {source, revision} = await probeAlignedMedia(selectedFilePath);
  void getMediaOrientation(source, revision).catch(console.warn);
  updateUserArchive(current=>({...current,lastMedia:source}));
  return source;
});

let trajectoryWorker: Worker | undefined;

async function closeTrajectoryWorker() {
  const worker = trajectoryWorker;
  if (!worker) return;
  await new Promise<void>(resolve => {
    // Let the worker reap its child processes before terminating it.
    const deadline = setTimeout(() => { void worker.terminate().catch(console.error); }, 2500);
    worker.once("exit", () => { clearTimeout(deadline); resolve(); });
    worker.postMessage({shutdown: true});
  });
}

function runTrajectoryWorker(input: TrajectoryWorkerInput, signal: AbortSignal,
    onProgress: (progress: Omit<MotionGpsProgress, "id">) => void): Promise<Extract<TrajectoryWorkerOutput, {result: unknown}>> {
  signal.throwIfAborted();
  if (!trajectoryWorker) {
    const worker = new Worker(path.join(__dirname, "trajectoryWorker.js"), {
      workerData: nativeCoreExecutable,
    });
    worker.on("error", error => {
      if (trajectoryWorker === worker) trajectoryWorker = undefined;
      console.error("Trajectory worker failed", error);
    });
    worker.once("exit", () => { if (trajectoryWorker === worker) trajectoryWorker = undefined; });
    trajectoryWorker = worker;
  }
  const worker = trajectoryWorker;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      signal.removeEventListener("abort", onAbort);
      worker.unref();
    };
    const onError = (error: unknown) => { cleanup(); reject(error); };
    const onExit = () => onError(new Error("轨迹计算进程已退出。"));
    const onAbort = () => {
      try { worker.postMessage({cancel: true}); }
      catch (error) { onError(error); }
    };
    const onMessage = (output: TrajectoryWorkerOutput) => {
      if ("progress" in output) {
        if (!signal.aborted) onProgress(output.progress);
        return;
      }
      cleanup();
      if ("error" in output) reject(new Error(output.error));
      else resolve(output);
    };
    worker.ref();
    worker.on("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    signal.addEventListener("abort", onAbort, { once: true });
    try { worker.postMessage(input); }
    catch (error) { onError(error); }
  });
}
type GpsJob = {sender: Electron.WebContents; id: string; request: MotionGpsRequest};
let currentGpsJob: GpsJob | undefined;
const gpsJobs = new LatestJobQueue<GpsJob>(async (
  job, isCurrent, signal,
) => {
  const {sender, id, request} = job;
  const publish = (update: MotionGpsWireUpdate) => {
    if (isCurrent() && !sender.isDestroyed()) sender.send(GPS_RESULT_CHANNEL, update);
  };
  try {
    if(!openedMediaPaths.has(request.sourcePath))throw new Error("请先载入该视频。");
    if ("datasetId" in request) {
      if (!Number.isSafeInteger(request.datasetId) || request.datasetId < 1) throw new Error("无效的原生轨迹。");
    } else if (!Array.isArray(request.points) || request.points.length > 100000 || !request.points.length) {
      throw new Error("匹配视频时段的 GPS 样本不足或范围过大。");
    }
    if (!validAlignmentOffset(request.offsetSeconds)) throw new Error("姿态对齐偏移无效。");
    const {source,revision}=await probeAlignedMedia(request.sourcePath);
    if (!isCurrent() || sender.isDestroyed()) return;
    if(source.creationTimeSeconds===undefined)throw new Error("请先对齐视频拍摄时间。");
    if(source.creationTimeSeconds!==request.creationTimeSeconds)throw new Error("视频拍摄时间已变化，请重新载入视频。");
    const start=alignedMediaStart(source.creationTimeSeconds,request.offsetSeconds);
    const rate = request.precision === "preview" ? 5
      : normalizeTrajectorySampleRate(request.precision === "export" ? request.sampleRateHz : undefined);
    const end = source.durationSeconds === null
      ? "datasetId" in request ? start : request.points.reduce((latest, point) =>
          Number.isFinite(point.timeSeconds) ? Math.max(latest, point.timeSeconds) : latest, start)
      : start + source.durationSeconds;
    const key = "points" in request && request.offsetSeconds === 0
      ? createHash("sha256").update(JSON.stringify(["motion-gps-native-v8", rate, revision, start, end, request.points])).digest("hex")
      : null;
    if (key) {
      const cached = await resources.read<PackedMotionGpsResult>("snapshots", key);
      if (cached) { publish({id,result:cached}); return; }
    }
    const progress = (update: Omit<MotionGpsProgress, "id">) => {
      if (isCurrent() && !sender.isDestroyed()) sender.send(GPS_PROGRESS_CHANNEL, {id, ...update});
    };
    if ("datasetId" in request) {
      const samples = nativeDatasets.hasOrientation(revision) ? undefined
        : await waitMediaOrientation(source, revision, signal);
      if (!isCurrent() || sender.isDestroyed()) return;
      const result = await nativeDatasets.fit(request.datasetId, start, end, rate, samples, signal, progress, revision);
      if (!isCurrent() || sender.isDestroyed()) {
        void nativeDatasets.release(result.nativeDatasetId).catch(console.warn);
        return;
      }
      publish({id, result});
      return;
    }
    const samples = await waitMediaOrientation(source, revision, signal);
    if (!isCurrent() || sender.isDestroyed()) return;
    const output = await runTrajectoryWorker({samples, points: request.points, start, end, sampleRateHz: rate},
      signal, progress);
    const result = output.result;
    if (!isCurrent() || sender.isDestroyed()) return;
    if(result.pointCount<2)throw new Error("GPS 与视频时间不重叠，请先完成时间对齐。");
    publish({id,result});
    if (key) void resources.write("snapshots",key,result).catch(console.warn);
  } catch (error) {
    publish({id,error:error instanceof Error?error.message:String(error)});
  } finally {
    if (currentGpsJob === job) currentGpsJob = undefined;
  }
});

ipcMain.on(POST_GPS_CHANNEL, (event, id: string, request: MotionGpsRequest | null) => {
  if (shutdown.isQuitting()) return;
  if (typeof id !== "string" || id.length > 100) return;
  const matches = (job: GpsJob) => job.sender === event.sender && job.id === id;
  if (!request) {
    if (currentGpsJob && matches(currentGpsJob)) currentGpsJob = undefined;
    gpsJobs.cancel(matches);
    return;
  }
  if (currentGpsJob?.request.precision === "export") {
    event.sender.send(GPS_RESULT_CHANNEL, {id, error: "正在准备导出轨迹，请稍后重试。"} satisfies MotionGpsWireUpdate);
    return;
  }
  const job = {sender: event.sender, id, request};
  if (request.precision === "export" && currentGpsJob && !currentGpsJob.sender.isDestroyed()) {
    currentGpsJob.sender.send(GPS_RESULT_CHANNEL, {id: currentGpsJob.id, error: "预览拟合已停止，正在准备导出轨迹。"} satisfies MotionGpsWireUpdate);
  }
  currentGpsJob = job;
  gpsJobs.post(job);
});

const aligningMedia = new Set<string>();
function validateAlignmentRequest({sourcePath, offsetSeconds}: MediaAlignmentRequest) {
  if (!openedMediaPaths.has(sourcePath)) throw new Error("请先载入该视频。");
  if (!validAlignmentOffset(offsetSeconds)) throw new Error("请输入一天以内的偏移，最多三位小数。");
  if (aligningMedia.has(sourcePath)) throw new Error("该视频正在写入对齐结果，请稍候。");
}

ipcMain.handle(ALIGN_MEDIA_CHANNEL, async (_event, request: MediaAlignmentRequest): Promise<MediaAlignmentResult> => {
  validateAlignmentRequest(request);
  const {sourcePath, offsetSeconds, creationTimeSeconds} = request;
  if (offsetSeconds === 0) throw new Error("总偏移为 0 秒。");
  aligningMedia.add(sourcePath);
  try {
    const {source, info, containerTime, residualMs}=await probeAlignedMedia(sourcePath);
    if(source.creationTimeSeconds===undefined||containerTime===undefined)throw new Error("视频没有可用的拍摄时间，无法应用秒数偏移。");
    if(source.creationTimeSeconds!==creationTimeSeconds)throw new Error("视频拍摄时间已变化，请重新载入视频。");
    const shift=splitAlignmentOffset(residualMs,offsetSeconds);
    const next={size:info.size,containerTime:alignedMediaStart(containerTime,shift.wholeSeconds),residualMs:shift.residualMs};
    // Match the current container timestamp on reopen, including an interrupted file replacement.
    if (residualMs || shift.residualMs || userArchive.mediaClockAdjustments?.[sourcePath]) {
      const corrections=shift.wholeSeconds?[next,{size:info.size,containerTime,residualMs}]:[next];
      updateUserArchive(current=>({...current,mediaClockAdjustments:{...current.mediaClockAdjustments,[sourcePath]:corrections}}));
    }
    const saved=shift.wholeSeconds?await shiftVideoTimestamps(sourcePath,shift.wholeSeconds):{timecodeUpdated:false};
    const updated={...source,creationTimeSeconds:alignedMediaStart(source.creationTimeSeconds,offsetSeconds)};
    return {offsetSeconds,...saved,source:updated};
  } finally {aligningMedia.delete(sourcePath);}
});

ipcMain.handle(
  TRANSCRIBE_MEDIA_CHANNEL,
  async (event, sourcePath: string): Promise<SubtitleTrack> => {
    if (!openedMediaPaths.has(sourcePath)) throw new Error("请先在当前工程中载入该视频。");
    const source=await probeMediaFile(sourcePath);
    const result=await localSpeech.transcribe(sourcePath,source.durationSeconds??0,update=>{if(!event.sender.isDestroyed())event.sender.send("speech:progress",update);});
    return {kind:"subtitle",language:"zh",source:"speech-recognition",cues:result.sentences};
  },
);

ipcMain.handle(
  SAVE_SUBTITLES_CHANNEL,
  async (
    _event,
    sourcePath: string,
    track: SubtitleTrack,
  ): Promise<SavedSubtitleTrack> => {
    if (!openedMediaPaths.has(sourcePath)) throw new Error("请先在当前工程中载入该视频。");
    const basePath = sourcePath.replace(/\.[^.]+$/, "");
    const jsonPath = `${basePath}.subtitles.json`;
    const srtPath = `${basePath}.subtitles.srt`;
    await writeFile(jsonPath, JSON.stringify(track, null, 2));
    await writeFile(srtPath, serializeSrt(track.cues));
    return { jsonPath, srtPath };
  },
);

const audioDocuments = new Map<string, AudioDocument>();
const audioJobs = new Set<string>();
const recordedSources = new Map<string, number>();
async function validateAudioSources(blocks: AudioBlock[], root: AudioDocument) {
  for (const b of blocks) {
    if(b.sourcePath && b.sourcePath !== root.sourcePath) {
      if(!recordedSources.has(b.sourcePath)) {
        const actual = await realpath(b.sourcePath);
        if(actual !== path.resolve(b.sourcePath) || path.dirname(actual) !== storage.paths.recordings || !/^[a-f0-9-]+\.wav$/i.test(path.basename(actual))) throw new Error("录音素材尚未载入。");
        const media = await probeMediaFile(actual);
        if(!media.durationSeconds) throw new Error("录音素材没有有效时长。");
        recordedSources.set(actual,media.durationSeconds); openedMediaPaths.add(actual);
      }
      if(recordedSources.get(b.sourcePath) !== b.sourceDuration) throw new Error("录音素材时长无效。");
    }
    if(b.sourcePath === root.sourcePath && b.sourceDuration !== root.duration) throw new Error("素材时长无效。");
  }
}
ipcMain.handle("audio-edit:prepare", async (_event, sourcePath: string, blocks: AudioBlock[]) => {
  const root = audioDocuments.get(sourcePath); if(!root) throw new Error("请先导入素材。");
  validateAudioBlocks(blocks, root.duration, true); await validateAudioSources(blocks, root);
});
ipcMain.handle("audio-edit:recording", async (_event, sourcePath: string | null, bytes: Uint8Array) => {
  const existing = sourcePath ? audioDocuments.get(sourcePath) : undefined;
  if(sourcePath && !existing) throw new Error("请先导入素材。");
  await mkdir(storage.paths.recordings, {recursive:true});
  const output = path.join(storage.paths.recordings, `${randomUUID()}.wav`);
  await saveRecordedAudio(bytes, output);
  const media = await probeMediaFile(output);
  if(!media.durationSeconds) throw new Error("录音没有有效时长。");
  recordedSources.set(output,media.durationSeconds); openedMediaPaths.add(output);
  const doc: AudioDocument = existing ?? {sourcePath:output,sourceName:"空格录音",duration:media.durationSeconds,blocks:[]};
  if(!existing) audioDocuments.set(output,doc);
  const tokens: AudioBlock[] = [{id:randomUUID(),kind:"speech",level:"phrase",sourcePath:output,sourceDuration:media.durationSeconds,start:0,end:media.durationSeconds,text:"录音"}];
  return {document:doc,tokens};
});
ipcMain.handle("audio-edit:open", async (): Promise<AudioDocument | null> => {
  const result = await openFileDialog("audio", {title: "导入音频或提取视频音轨", properties: ["openFile"], filters: [{name: "音频 / 视频", extensions: ["m4a", "mp3", "wav", "flac", "ogg", "aac", "mp4", "mov", "mkv", "webm"]}]});
  if (result.canceled || !result.filePaths[0]) return null;
  const media = await probeMediaFile(result.filePaths[0]);
  if (!media.tracks.some(t => t.kind === "audio") || !media.durationSeconds) throw new Error("文件没有可用音轨或时长。");
  const doc: AudioDocument = {sourcePath: media.sourcePath, sourceName: media.sourceName, duration: media.durationSeconds, blocks: []};
  audioDocuments.set(doc.sourcePath, doc);
  openedMediaPaths.add(doc.sourcePath);
  return doc;
});
ipcMain.handle("audio-edit:transcribe", async (event, sourcePath: string, granularity: "word" | "phrase") => {
  const doc = audioDocuments.get(sourcePath);
  if (!doc) throw new Error("请先导入音频。");
  if (audioJobs.has(sourcePath)) throw new Error("该文件正在处理。");
  if (!["word", "phrase"].includes(granularity)) throw new Error("分块方式无效。");
  audioJobs.add(sourcePath);
  try {
    const result=await localSpeech.transcribe(sourcePath,doc.duration,update=>{if(!event.sender.isDestroyed())event.sender.send("speech:progress",update);});
    doc.blocks = coarseAudioBlocks(granularity==="word"?result.words:result.sentences, doc.duration, randomUUID);
    return doc.blocks;
  } finally { audioJobs.delete(sourcePath); }
});
ipcMain.handle("audio-edit:split", async (event, sourcePath: string, block: AudioBlock): Promise<AudioBlock[]> => {
  const doc = audioDocuments.get(sourcePath);
  if (!doc) throw new Error("请先导入音频。");
  await validateAudioSources([block], doc);
  validateAudioBlocks([block], doc.duration);
  if (block.kind === "silence" || block.kind === "extension") return [];
  if (audioJobs.has(sourcePath)) throw new Error("该素材正在处理，请稍候。");
  audioJobs.add(sourcePath);
  try {
    const result=await localSpeech.transcribe(block.sourcePath??sourcePath,block.sourceDuration??doc.duration,update=>{if(!event.sender.isDestroyed())event.sender.send("speech:progress",update);});
    const words=result.words.filter(c=>c.startTimeSeconds<block.end && c.endTimeSeconds>block.start).map(c=>({...c,startTimeSeconds:Math.max(0,c.startTimeSeconds-block.start),endTimeSeconds:Math.min(block.end,c.endTimeSeconds)-block.start}));
    return refineAudioBlock(block,words,randomUUID);
  } finally {audioJobs.delete(sourcePath);}
});
ipcMain.handle("audio-edit:export", async (_event, sourcePath: string, blocks: AudioBlock[]) => {
  const doc = audioDocuments.get(sourcePath);
  if (!doc) throw new Error("请先导入音频。");
  await validateAudioSources(blocks, doc);
  validateAudioBlocks(blocks, doc.duration);
  const result = await dialog.showSaveDialog({title: "导出 token 音频及同名字幕", defaultPath: `${path.parse(doc.sourceName).name}.edited.wav`, filters: [{name: "WAV 音频", extensions: ["wav"]}]});
  if (result.canceled || !result.filePath) return null;
  const output = result.filePath;
  if (path.resolve(output) === path.resolve(sourcePath)) throw new Error("不能覆盖原始音频。");
  await renderAudioEdit(sourcePath, blocks, doc.duration, output);
  const base = output.replace(/\.[^.]+$/, "");
  await writeFile(`${base}.srt`, serializeSrt(audioOutputCues(blocks)));
  await writeFile(`${base}.audio-edit.json`, JSON.stringify({version: 1, sourcePath, tokens: blocks}, null, 2));
  return output;
});

// Annotation documents are stored as JSON; KML is only an import/export format.
ipcMain.handle("annotations:load", async () => {
  const saved = storage.paths.annotations;
  const source = app.isPackaged
    ? path.resolve(app.getAppPath(), "RawData/annotations/Example_annotations.json")
    : path.resolve(app.getAppPath(), "../RawData/annotations/Example_annotations.json");
  let sourceContent: string | null = null;
  try {
    sourceContent = await readFile(source, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  if (sourceContent !== null) {
    const signature = createHash("sha256").update(sourceContent).digest("hex");
    const previousSignature = userArchive.migrations?.annotationsSourceSignature;
    if (signature !== previousSignature) {
      updateUserArchive(current=>({...current,migrations:{...current.migrations,annotationsSourceSignature:signature}}));
      return { name: "摩旅/自驾", content: sourceContent };
    }
  }

  try {
    return { name: "我的地图", content: await readFile(saved, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return sourceContent === null ? null : { name: "摩旅/自驾", content: sourceContent };
});
ipcMain.handle("annotations:open", async () => {
  const result = await dialog.showOpenDialog({title:"导入地图标注", properties:["openFile"], filters:[{name:"KML / 地图项目", extensions:["kml","json"]}]});
  if(result.canceled || !result.filePaths[0]) return null;
  const filePath = result.filePaths[0];
  if ((await stat(filePath)).size > 40 * 1024 * 1024) throw new Error("地图文件超过 40 MB。");
  return {name:path.basename(filePath),content:await readFile(filePath,"utf8")};
});
let annotationSaveQueue: Promise<void> = Promise.resolve();
ipcMain.handle("annotations:save", async (_event, content: string) => {
  if(typeof content !== "string" || Buffer.byteLength(content) > 40 * 1024 * 1024) throw new Error("地图项目过大或无效。");
  const parsed = JSON.parse(content);
  if(parsed.format !== "replaymod.annotations" || parsed.version !== 1 || !Array.isArray(parsed.nodes)) throw new Error("地图项目格式无效。");
  const target = storage.paths.annotations;
  const save = annotationSaveQueue.catch(() => {}).then(async () => {
    const temporary = `${target}.tmp`;
    await writeFile(temporary, content, "utf8");
    await rename(temporary, target);
  });
  annotationSaveQueue = save;
  await save;
});
ipcMain.handle("annotations:export", async (_event, content: string, format: string) => {
  if(typeof content !== "string" || Buffer.byteLength(content) > 40 * 1024 * 1024 || !["kml","json"].includes(format)) throw new Error("导出内容无效。");
  const result = await dialog.showSaveDialog({title:"导出地图标注",defaultPath:`我的地图.${format}`,filters:[{name:format.toUpperCase(),extensions:[format]}]});
  if(result.canceled || !result.filePath) return null;
  await writeFile(result.filePath,content,"utf8");
  return result.filePath;
});

const installDesktopMenu = () => {
  const mac = process.platform === "darwin";
  if (!mac && process.platform !== "win32") return;
  const command = (id: MenuAction, label: string, accelerator: string) => ({
    id, label, accelerator, enabled: false,
    click: () => BrowserWindow.getFocusedWindow()?.webContents.send(MENU_ACTION_CHANNEL, id),
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: "ReplayMod Reality", submenu: [
      { role: "about", label: "关于 ReplayMod Reality" },
      { type: "separator" },
      { label: "打开缓存目录", click: () => { void shell.openPath(storage.paths.cache); } },
      ...(mac ? [
        { type: "separator" }, { role: "services", label: "服务" },
        { type: "separator" }, { role: "hide", label: "隐藏 ReplayMod Reality" },
        { role: "hideOthers", label: "隐藏其他" }, { role: "unhide", label: "显示全部" },
      ] as const : []),
      { type: "separator" }, { role: "quit", label: "退出 ReplayMod Reality" },
    ] },
    { label: "项目", submenu: [
      command("open-location", "载入位置数据…", "CommandOrControl+O"),
      command("open-media", "载入 DJI 视频…", "CommandOrControl+Shift+O"),
      { type: "separator" }, { role: "close", label: "关闭窗口" },
    ] },
    { label: "编辑", submenu: [
      { role: "undo", label: "撤销" }, { role: "redo", label: "重做" },
      { type: "separator" }, { role: "cut", label: "剪切" },
      { role: "copy", label: "复制" }, { role: "paste", label: "粘贴" },
      { role: "selectAll", label: "全选" },
    ] },
    { label: "视图", submenu: [
      command("open-subtitles", "打开字幕编辑器", "CommandOrControl+Shift+T"),
      { type: "separator" }, { role: "resetZoom", label: "实际大小" },
      { role: "zoomIn", label: "放大界面" }, { role: "zoomOut", label: "缩小界面" },
      { type: "separator" }, { role: "togglefullscreen", label: "切换全屏" },
      ...(process.env.REPLAYMOD_PERFORMANCE_DEBUG === "1" ? [{ role: "toggleDevTools", label: "开发者工具" } as const] : []),
      ...(gpuExportAvailable() && process.env.REPLAYMOD_PERFORMANCE_DEBUG === "1" ? [{
        label: "检查导出 GPU 共享纹理",
        click: () => void runGpuExportProbe().then(
          value => console.info("[export-gpu] Shared texture opened:", value),
          error => console.error("[export-gpu] Shared texture probe failed:", error),
        ),
      }] : []),
    ] },
    { label: "输出", submenu: [
      command("set-in", "将播放头设为入点", "CommandOrControl+Alt+I"),
      command("set-out", "将播放头设为出点", "CommandOrControl+Alt+O"),
    ] },
    ...(mac ? [{ role: "windowMenu", label: "窗口" } as const] : []),
  ]));
};

ipcMain.on(MENU_STATE_CHANNEL, (event, state: MenuState) => {
  if (!state || typeof state !== "object") return;
  const window = BrowserWindow.fromWebContents(event.sender);
  if (!window || window !== BrowserWindow.getFocusedWindow()) return;
  const menu = Menu.getApplicationMenu();
  for (const [id, enabled] of Object.entries({
    "open-location": state.openLocation, "open-media": state.openMedia,
    "open-subtitles": state.subtitles, "set-in": state.range, "set-out": state.range,
  })) {
    const item = menu?.getMenuItemById(id);
    if (item) item.enabled = enabled === true;
  }
});

const createWindow = (): void => {
  if (shutdown.isQuitting()) return;
  const mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    ...windowBackgroundOptions(),
    title: "ReplayMod Reality",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.webContents.setUserAgent(
    `ReplayModReality/${app.getVersion()} (${process.platform}; Electron)`,
  );
  const removeScrollInput = installScrollInput(mainWindow);
  mainWindow.once("closed", removeScrollInput);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) {
      void shell.openExternal(url);
    }

    return { action: "deny" };
  });

  const page = MAIN_WINDOW_VITE_DEV_SERVER_URL
    ? mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL)
    : mainWindow.loadFile(
      path.join(
        __dirname,
        `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`,
      ),
    );
  void page.catch(error => {
    if (mainWindow.isDestroyed() || shutdown.isQuitting()) return;
    console.error("Failed to load the ReplayMod Reality window", error);
    app.quit();
  });
};

const nativeCoreFilename = process.platform === "win32" ? "replaymod-core.exe" : "replaymod-core";
const nativeCoreExecutable = path.join(
  app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "native", "build"),
  nativeCoreFilename,
);
const nativeDatasets = new NativeDatasets(nativeCoreExecutable);

const probeMode = process.env.REPLAYMOD_GPU_EXPORT_PROBE;
const sequenceProbe = probeMode === "sequence" || probeMode === "sequence-single" || probeMode === "sequence-four" ||
  probeMode === "sequence-annotations" || probeMode === "sequence-auto";
const launchGpuProbe = process.env.REPLAYMOD_PERFORMANCE_DEBUG === "1" &&
  (probeMode === "1" || probeMode === "texture" || probeMode === "single" || sequenceProbe);
const shutdown = installShutdown(async () => {
  gpsJobs.cancel(() => true);
  nativeDatasets.close();
  const gpu = [...gpuExports.values()];
  for (const {controller} of gpu) controller.abort();
  const results = await Promise.allSettled([
    offlineExports.cancelAll(),
    Promise.allSettled(gpu.map(({done}) => done)),
    localSpeech.close(),
    closeTrajectoryWorker(),
    stopChildren(),
    Promise.allSettled([screeningMigration, confirmedFlightSaveQueue]).then(() => resources.drain()),
  ]);
  for (const result of results) {
    if (result.status === "rejected") console.error("Shutdown cleanup failed", result.reason);
  }
}, () => {
  nativeDatasets.close();
  killChildren();
}, !launchGpuProbe);

if (MAIN_WINDOW_VITE_DEV_SERVER_URL) shutdown.watchLauncher(process.ppid);

async function runGpuExportProbe(includeMap = true, textureRows: 1 | 2 = 2) {
  if (!gpuExportAvailable()) throw new Error("当前环境未提供 Windows 原生 GPU 导出");
  const lastMedia = userArchive.lastMedia as MediaSource | undefined;
  const source = lastMedia ? (await probeAlignedMedia(lastMedia.sourcePath)).source : undefined;
  return probeExportGpu(gpuExecutable(), source, {
    load: loadGpuOverlay,
    center: (userArchive.workspace["map-camera"] as {center?: [number, number]} | undefined)?.center ?? [116.39, 39.9],
    showMap: includeMap && Boolean(userArchive.settings.maptilerApiKey),
    textureRows,
  });
}

async function runGpuSequenceProbe(textureRows: 1 | 2 | 4 | undefined, includeAnnotations: boolean) {
  const lastMedia = userArchive.lastMedia as MediaSource | undefined;
  const location = userArchive.lastDatasetSource;
  const range = userArchive.workspace.exportRange;
  if (!lastMedia || !location || !Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite)) {
    throw new Error("GPU 序列诊断需要已保存的视频、轨迹和导出区间。");
  }
  const [{source}, {dataset}] = await Promise.all([
    probeAlignedMedia(lastMedia.sourcePath),
    readLocationCsvSnapshot(location.mainFilePath, location.photoFilePath),
  ]);
  const video = source.tracks.find(track => track.kind === "video");
  const duration = compositeSourceDuration(source);
  if (!video?.width || !video.height || source.creationTimeSeconds === undefined || duration === null) {
    throw new Error("GPU 序列诊断需要带拍摄时间的视频。");
  }
  const mediaStart = Math.round(source.creationTimeSeconds * 1000);
  const start = Math.max(mediaStart, range[0]);
  const probeSeconds = process.env.REPLAYMOD_GPU_PROBE_SECONDS;
  const seconds = probeSeconds === undefined ? undefined : Number(probeSeconds);
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) {
    throw new Error("GPU 序列诊断时长必须大于零。");
  }
  const end = Math.min(mediaStart + duration * 1000, seconds === undefined ? range[1] : start + seconds * 1000);
  const settings = userArchive.workspace["export-settings"] as {fps?: number; bitrate?: number} | undefined;
  const annotations: GpuOverlaySnapshot["annotations"] = includeAnnotations
    ? compileAnnotationGeometry(parseAnnotationProject(await readFile(storage.paths.annotations, "utf8"), "annotations"), null)
    : {type: "FeatureCollection" as const, features: []};
  if (includeAnnotations && process.env.REPLAYMOD_GPU_PROBE_MARKER === "1") {
    const {longitude, latitude} = sample(dataset, start);
    annotations.features.push({
      type: "Feature", id: "probe-route", properties: {id: "probe-route", color: "#ff00ff"},
      geometry: {type: "LineString", coordinates: [
        [longitude - 0.00015, latitude + 0.00008], [longitude + 0.00015, latitude + 0.00008],
      ]},
    });
  }
  const id = randomUUID();
  const requestedOutput = process.env.REPLAYMOD_GPU_PROBE_OUTPUT;
  const destination = requestedOutput ? path.resolve(requestedOutput) : path.join(tmpdir(), `replay-gpu-sequence-${id}.mp4`);
  if (!/\.mp4$/i.test(destination)) throw new Error("GPU 序列诊断输出文件必须使用 .mp4 扩展名。");
  // Full-interval diagnostics can take several minutes on the native encoder.
  const signal = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(180_000, Math.ceil(end - start) * 2)));
  openedMediaPaths.add(source.sourcePath);
  try {
    console.info(`[export-gpu] Sequence probe layers=${textureRows ?? "auto"}, seconds=${(end - start) / 1000}, annotationFeatures=${annotations.features.length}`);
    const result = await runGpuExport(undefined, id, {
      width: video.width, height: video.height, start, end,
      fps: settings?.fps ?? 60, bitrate: (settings?.bitrate ?? 24) * 1_000_000,
    }, {sourcePath: source.sourcePath, offsetSeconds: (start - mediaStart) / 1000, codec: "h264"}, {
      trajectory: clipOverlayDataset(dataset, start - 61_000, end + 2_000),
      movement: clipOverlayDataset(dataset, start - 61_000, end + 61_000, true),
      visibility: {...defaultLayerVisibility, ...userArchive.workspace["render-layer-visibility"] as object, annotations: includeAnnotations},
      annotations,
      showStats: true, showMap: true, headingStart: mediaStart,
    }, signal, {destination, textureRows});
    if (!result) throw new Error("GPU 序列诊断未生成视频。");
    const bytes = (await stat(result.path)).size;
    if (requestedOutput) console.info(`[export-gpu] Probe output: ${result.path}`);
    else await rm(result.path, {force: true});
    return `Sequence probe verified ${bytes} bytes`;
  } finally {
    if (!requestedOutput) await rm(destination, {force: true});
  }
}

void app.whenReady().then(() => {
  if (shutdown.isQuitting()) return;
  try { storage.settings.read(); }
  catch {
    dialog.showErrorBox("无法读取应用配置", `请检查配置文件：${storage.paths.config}\n原文件已保留，未重置配置。`);
    app.quit();
    return;
  }
  installMediaPreviewProtocol(openedMediaPaths);
  installDisplayHDR();
  installDesktopMenu();
  if (launchGpuProbe) {
    const probe = sequenceProbe ? runGpuSequenceProbe(probeMode === "sequence-auto" || probeMode === "sequence-annotations" ? undefined :
      probeMode === "sequence-single" ? 1 : probeMode === "sequence-four" ? 4 : 2, probeMode === "sequence-annotations")
      : runGpuExportProbe(probeMode !== "texture", probeMode === "single" ? 1 : 2);
    void probe.then(
      value => { console.info("[export-gpu] Shared texture opened:", value); app.quit(); },
      error => { console.error("[export-gpu] Shared texture probe failed:", error); app.exit(1); },
    );
    return;
  }
  createWindow();
  if (process.env.REPLAYMOD_PERFORMANCE_DEBUG === "1") {
    console.log("Performance debug enabled. Open View → Developer Tools to record rendering.");
    const sample = setInterval(() => {
      const metrics = app.getAppMetrics().map(({pid, type, cpu, memory}) => ({
        pid, type, cpuPercent: Number(cpu.percentCPUUsage.toFixed(2)),
        workingSetMiB: Number((memory.workingSetSize / 1024).toFixed(1)),
      }));
      console.log(`[performance] ${new Date().toISOString()} ${JSON.stringify(metrics)}`);
    }, 2000);
    app.once("before-quit", () => clearInterval(sample));
  }
  void nativeDatasets.ping().catch(error => {
    if (!shutdown.isQuitting()) console.warn("Native core probe failed", error);
  });

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});
