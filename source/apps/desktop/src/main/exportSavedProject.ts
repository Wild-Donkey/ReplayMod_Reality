import { homedir } from "node:os";
import { createHash } from "node:crypto";
import path from "node:path";
import { readFile, stat } from "node:fs/promises";
import { extractDjiOrientation, probeMediaFile } from "../../../../packages/media/src";
import type { OrientationSample } from "../../../../packages/media/src/types";
import { findCompositeAudioMuxer, findCompositeVideoEncoder, findTransparentVideoEncoder } from "../../../../packages/media/src/raw-video";
import { parseAnnotationProject } from "../renderer/features/annotations/annotations";
import { mediaHeadingAnchors } from "../renderer/features/export/MinimapHeading";
import { compileAnnotationGeometry } from "../renderer/render-engine/AnnotationGeometry";
import { defaultLayerVisibility } from "../renderer/render-engine/LayerVisibility";
import { alignedMediaStart } from "../shared/mediaAlignment";
import { compositeSourceDuration, OfflineFramePlan } from "../shared/overlayExport";
import { GpuExportJob } from "./gpuExportJob";
import { MapResources } from "./mapResources";
import { loadNativeExportMapStyle } from "./nativeExportMapStyle";
import { NativeDatasets } from "./nativeDatasets";
import { normalizeTrajectorySampleRate } from "./nativeTrajectoryFit";
import { UserArchiveStore } from "./storage/archive";
import { storagePaths } from "./storage/paths";
import { ResourceCache } from "./storage/resourceCache";
import { orientationHeadingColumns } from "./orientationHeadingColumns";

export type SavedExportMode = "hardware" | "hdr10" | "h264" | "hevc" | "amf-hevc" | "transparent";

export async function exportSavedProject(sourceRoot: string, destination: string, seconds?: number, mode: SavedExportMode = "hardware") {
  const transparent = mode === "transparent";
  const hdr10 = mode === "hdr10";
  const amf = mode === "amf-hevc";
  const softwareCodec = transparent ? "vp9" : amf || mode === "hevc" ? "hevc" : mode === "h264" ? "h264" : undefined;
  const extension = transparent ? ".webm" : ".mp4";
  const {APPDATA, REPLAYMOD_MAPLIBRE_NATIVE_SDK: sdk} = process.env;
  if (process.platform !== "win32" || !APPDATA || !sdk) throw new Error("原生导出需要 Windows 和 MapLibre Native SDK");
  if (!destination.toLowerCase().endsWith(extension) || (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0))) {
    throw new Error(`请指定 ${extension} 输出路径和可选的正数时长`);
  }
  const paths = storagePaths(process.platform, homedir(), APPDATA, process.env);
  const archive = new UserArchiveStore(paths.archive).read();
  const media = archive?.lastMedia as {sourcePath?: string} | undefined;
  const datasetSource = archive?.lastDatasetSource;
  const range = archive?.workspace.exportRange;
  if (!archive || (!transparent && typeof media?.sourcePath !== "string") || !datasetSource || !Array.isArray(range) || range.length !== 2 || !range.every(Number.isFinite)) {
    throw new Error(transparent ? "已保存项目需要轨迹和导出区间" : "已保存项目需要视频、轨迹和导出区间");
  }
  const key = archive.settings.maptilerApiKey;
  const build = path.join(sourceRoot, "native", "build");
  const datasets = new NativeDatasets(path.join(build, "replaymod-core.exe"));
  const signal = AbortSignal.timeout(60_000);
  const cache = new ResourceCache(paths.cache, archive.settings.cacheLimitMB * 1024 * 1024, async () => {});
  const resources = new MapResources(cache, fetch);
  let job: GpuExportJob | undefined;
  try {
    const mediaPath = typeof media?.sourcePath === "string" ? media.sourcePath : undefined;
    const [source, info, dataset, ffmpeg] = await Promise.all([
      mediaPath ? probeMediaFile(mediaPath) : undefined,
      mediaPath ? stat(mediaPath) : undefined,
      datasets.import(datasetSource.mainFilePath, datasetSource.photoFilePath),
      transparent ? findTransparentVideoEncoder() : mode === "h264" || mode === "hevc"
        ? findCompositeVideoEncoder(mode) : findCompositeAudioMuxer(),
    ]);
    if (!ffmpeg) throw new Error("未找到支持所选导出格式的 FFmpeg");
    const video = source?.tracks.find(track => track.kind === "video");
    if (hdr10 && !video?.hdr10) throw new Error("HDR10 导出需要 PQ、BT.2020 和有限范围的十位原片。");
    const duration = source ? compositeSourceDuration(source) : null;
    const containerTime = source?.creationTimeSeconds;
    if (!transparent && (!video?.width || !video.height || duration === null || containerTime === undefined)) {
      throw new Error("原生导出需要带拍摄时间的原片");
    }
    const residual = (mediaPath && info ? archive.mediaClockAdjustments?.[mediaPath]?.find(record =>
      record.size === info.size && record.containerTime === containerTime)?.residualMs : undefined) ?? 0;
    const alignedStart = containerTime === undefined ? undefined : alignedMediaStart(containerTime, residual / 1000);
    const mediaStart = alignedStart === undefined ? undefined : Math.round(alignedStart * 1000);
    const start = transparent ? range[0] : Math.max(mediaStart!, range[0]);
    const limit = transparent ? range[1] : Math.min(mediaStart! + duration! * 1000, range[1]);
    const end = Math.min(limit, seconds === undefined ? Infinity : start + seconds * 1000);
    const settings = archive.workspace["export-settings"] as {fps?: number; bitrate?: number; showStats?: boolean; width?: number; height?: number} | undefined;
    const fps = settings?.fps ?? 60;
    const bitrate = (settings?.bitrate ?? 24) * 1_000_000;
    const width = (softwareCodec ? settings?.width : undefined) ?? video?.width ?? 1920;
    const height = (softwareCodec ? settings?.height : undefined) ?? video?.height ?? 1080;
    const plan = new OfflineFramePlan({width, height, start, end, fps, bitrate});
    const visibility = {...defaultLayerVisibility, ...archive.workspace["render-layer-visibility"] as object};
    const movement = await datasets.exportSlice(dataset.nativeDatasetId!, start - 61_000, end + 61_000, signal);
    const annotations = visibility.annotations
      ? await readFile(paths.annotations, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      }) : null;
    const style = await loadNativeExportMapStyle(resources, key, archive.settings.mapLanguage,
      Intl.DateTimeFormat().resolvedOptions().locale, visibility,
      annotations ? compileAnnotationGeometry(parseAnnotationProject(annotations, "annotations"), null) : null, signal);
    const exiftool = path.resolve(sourceRoot, "..", ".tools", "exiftool", "exiftool.exe");
    const revision = info ? JSON.stringify([mediaPath, info.size, info.mtimeMs, info.ino]) : undefined;
    const orientationKey = createHash("sha256").update(`dji-orientation-v1:${revision}`).digest("hex");
    const orientation = source && (source.isLikelyDji || source.djiMetadataTrackIndexes.length)
      ? await cache.read<OrientationSample[]>("snapshots", orientationKey).catch(() => null)
        ?? await extractDjiOrientation(source.sourcePath, exiftool) : [];
    const columns = orientationHeadingColumns(orientation);
    const heading = mediaStart !== undefined && columns.times.length
      ? {...columns, start: mediaStart, anchors: mediaHeadingAnchors(movement, columns.times, columns.headings, mediaStart)} : undefined;
    let trajectoryId = dataset.nativeDatasetId!;
    const fitDuration = source?.durationSeconds;
    if (dataset.nativeDatasetId !== undefined && fitDuration && alignedStart !== undefined && mediaStart !== undefined && dataset.timeBounds[1] >= mediaStart &&
        dataset.timeBounds[0] <= (alignedStart + fitDuration) * 1000) {
      console.info("[export] 拟合轨迹");
      const fit = await datasets.fit(dataset.nativeDatasetId, alignedStart, alignedStart + fitDuration,
        normalizeTrajectorySampleRate(fps), orientation, new AbortController().signal, () => {}, revision);
      console.info(`[export] 拟合点 ${fit.pointCount} · 姿态约束 ${fit.attitudeConstraints}`);
      trajectoryId = fit.nativeDatasetId;
    }
    const trajectory = await datasets.exportSlice(trajectoryId, start - 61_000, end + 4_000);
    let lastProgress = 0;
    job = new GpuExportJob(path.join(build, amf ? "export-texture-amf-map-win.exe" : "export-texture-map-win.exe"),
      ffmpeg, mediaPath ?? "", path.resolve(destination),
      fps, plan.totalFrames, transparent ? 0 : (start - mediaStart!) / 1000, bitrate, "map", amf ? fps : undefined,
      !transparent && (source?.tracks.some(track => track.kind === "audio") ?? false), {
        style, libraries: path.resolve(sdk, "bin"), cachePath: path.join(paths.cache, "native-map.sqlite3"),
        trajectory, movement, drawTrail: visibility.trajectory, meterTerrain: Boolean(key) && visibility.elevation, heading, hdr10,
        frameGrid: {start, showStats: settings?.showStats ?? true, onFrame: completed => {
          const now = Date.now();
          if (now - lastProgress >= 1000 || completed === plan.totalFrames) {
            console.info(`[export] ${completed}/${plan.totalFrames}`);
            lastProgress = now;
          }
        }},
      }, undefined, undefined, softwareCodec ? {codec: softwareCodec, width, height} : undefined);
    const result = await job.finish();
    if (amf) console.info(`[export] AMD AMF · 直接编码 GPU 纹理 ${job.stats?.directAmfFrames ?? 0} 帧`);
    return result;
  } finally {
    datasets.close();
    await job?.cancel();
  }
}
