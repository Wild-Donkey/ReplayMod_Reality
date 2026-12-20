import type {MapLanguage} from "../../../shared/settings";
import { normalizeLongitudeDelta } from "../../shared/geography";
import {createPublicBasemap, publicBasemapStyle} from "../map/PublicBasemap";
import {composeNavigationFrame, FrameRenderError, waitNavigationFrame as waitForNavigationFrame} from "./NavigationFrame";
import {type TrailPoint} from "./MinimapTrail";
import { MINIMAP_SIZE } from "./CircularMinimap";
import {drawOverlay} from "./drawOverlay";
import { createExportScene } from "../../render-engine/export/ReplaySceneExport";
import { ReplayCanvasCapture } from "../../render-engine/export/ReplayCanvasCapture";
import { compositeOverlayAtlas, compositeSourceDuration, OfflineFramePlan, type CompositeExportRequest } from "../../../shared/overlayExport";
import { videoTimeBounds } from "./VideoPreview";
import { renderOfflineFrames } from "../../render-engine/export/OfflineFramePump";
import { useCachedState, cachedMapRequest } from "../../shared/cache";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {getHDRState, watchDisplayHDR} from "../../shared/displayHDR";
import { createPortal } from "react-dom";
import maplibregl from "maplibre-gl";
import type { PointDataset, TimeBounds } from "../../../../../../packages/data/src";
import type { MediaSource } from "../../../../../../packages/media/src";
import { registerMapStyleChannels } from "../../render-engine/MapRenderChannels";
import type { ReplayScene } from "../../render-engine/ReplayScene";
import { committedAnnotationGeometry } from "../../render-engine/AnnotationGeometry";
import { timelineMetricClientFor, useTimelineMetricClient } from "../timeline/TimelineMetricClient";
import {calibrateMediaHeading, mapCourseTrack, MAP_TRAJECTORY_HZ} from "./MinimapHeading";
import {clipOverlayDataset, sample, sampleTrail} from "./OverlayTrajectory";
import {pinExportDatasets} from "./exportDatasetPins";
import {frameMetricQuery, frameMetricStride} from "../../../shared/timelineMetrics";


interface ExportSettings {
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  rateControl?: "quality" | "bitrate";
  crf?: number;
  showStats: boolean;
  showMap: boolean;
  followSource: boolean;
  encodingPreset?: keyof typeof encodingPresets;
  format?: "h264" | "hevc" | "hdr10" | "transparent";
  encoder?: "auto" | "software" | "gpu" | "gpu-amf";
}

const nearestBitrate = (bitrate: number | null | undefined) => {
  const mbps = (bitrate ?? 12_000_000) / 1_000_000;
  return [6, 12, 24, 48].reduce((best, value) => Math.abs(value - mbps) < Math.abs(best - mbps) ? value : best, 12);
};

const formatBytes = (bytes: number) => {
  if (bytes >= 1_000_000_000) return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000).toFixed(1)} KB`;
};
const hardwareNames = {videotoolbox: "VideoToolbox", nvenc: "NVENC", qsv: "Quick Sync", amf: "AMF"};
const encodingPresets = {
  quality: {label: "高质量（较慢）", cpuUsed: 2},
  balanced: {label: "平衡", cpuUsed: 4},
  fast: {label: "快速", cpuUsed: 5},
} as const;
const crfPresets = [
  {value: 23, label: "高画质", h264: 18, hevc: 21, hardware: 82},
  {value: 30, label: "均衡", h264: 23, hevc: 26, hardware: 70},
  {value: 36, label: "较小体积", h264: 28, hevc: 31, hardware: 55},
];
const crfForFormat = (preset: typeof crfPresets[number], format: NonNullable<ExportSettings["format"]>) =>
  format === "transparent" ? preset.value : preset[format === "hdr10" ? "hevc" : format];

type OverlayExportProps = { dataset: PointDataset; movementDataset: PointDataset; range: TimeBounds; apiKey: string; mapLanguage: MapLanguage; scene: ReplayScene; source?: MediaSource|null; mediaOffsetMs?: number; active?: boolean; previewContainer?: HTMLDivElement|null; previewTime?: number|null; prepareExportDataset?: (sampleRateHz: number, signal: AbortSignal) => Promise<PointDataset|undefined> };

type QueueResult = {status: "已完成" | "失败" | "已取消"; message?: string};
type ExportJob = {
  destination: {id: string; path: string};
  props: OverlayExportProps;
  settings: ExportSettings;
  release: () => void;
  controller: AbortController;
};
type QueueEntry = {id: string; label: string; path: string; job?: ExportJob; result?: QueueResult};

export function ExportWorkspace({current}: {current: OverlayExportProps | null}) {
  const [entries, setEntries] = useState<QueueEntry[]>([]);
  const [running, setRunning] = useState(false);
  const [interactiveBusy, setInteractiveBusy] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const activeEntry = running ? entries.find(entry => entry.job) : undefined;
  const activeJob = activeEntry?.job;
  const exportActive = running || interactiveBusy;

  useEffect(() => {
    const bridge = window.replaymod;
    if (!exportActive || !bridge) return;
    bridge.setExportActive(true);
    return () => bridge.setExportActive(false);
  }, [exportActive]);

  useEffect(() => {
    if (running && !activeJob) setRunning(false);
  }, [running, activeJob]);

  const enqueue = (job: ExportJob) => {
    const {source, range} = job.props;
    const label = `${source?.sourceName ?? "透明叠层"} · ${new Date(range[0]).toLocaleString("zh-CN")} – ${new Date(range[1]).toLocaleTimeString("zh-CN")}`;
    setEntries(previous => [...previous, {id: job.destination.id, label, path: job.destination.path, job}]);
  };

  const remove = (job: ExportJob) => {
    job.release();
    setEntries(previous => previous.filter(entry => entry.id !== job.destination.id));
  };

  const finish = (job: ExportJob, result: QueueResult) => {
    job.release();
    setProgress(null);
    setEntries(previous => previous.map(entry => entry.id === job.destination.id
      ? {...entry, job: undefined, result} : entry));
  };

  return <>
    {current ? <OverlayExport {...current} queueRunning={running} onEnqueue={enqueue} onBusyChange={setInteractiveBusy}/>
      : <div className="inspector-empty"><div className="inspector-icon">i</div><p>载入轨迹后可导出视频。</p></div>}
    {entries.length > 0 && <section className="export-queue" aria-label="导出队列">
      <div className="export-queue-actions">
        <h3>导出队列</h3>
        <button type="button" disabled={running || interactiveBusy || !entries.some(entry => entry.job)}
          onClick={() => setRunning(true)}>开始队列</button>
        {entries.some(entry => entry.result) && <button type="button"
          onClick={() => setEntries(previous => previous.filter(entry => entry.job))}>清除记录</button>}
      </div>
      <ol>
        {entries.map(entry => {
          const isActive = entry === activeEntry;
          const job = entry.job;
          return <li key={entry.id}>
            <strong>{entry.label}</strong>
            <small title={entry.path}>{entry.path}</small>
            <div className="export-queue-actions">
              <span role="status">{entry.result?.status ?? (isActive
                ? job?.controller.signal.aborted ? "正在取消…" : progress === null ? "正在准备…" : progress >= 1 ? "正在保存…" : `导出中 ${Math.min(99, Math.round(progress * 100))}%`
                : "等待导出")}</span>
              {job && <button type="button" disabled={job.controller.signal.aborted} onClick={() => {
                if (isActive) { job.controller.abort(); setProgress(null); }
                else remove(job);
              }}>{isActive ? "取消" : "移除"}</button>}
            </div>
            {entry.result?.message && <small>{entry.result.message}</small>}
          </li>;
        })}
      </ol>
    </section>}
    {activeJob && <OverlayExport key={activeJob.destination.id} {...activeJob.props} job={activeJob}
      onJobProgress={setProgress} onJobResult={result => finish(activeJob, result)}/>}
  </>;
}

function OverlayExport({dataset, movementDataset, range, apiKey, mapLanguage, scene, source = null,
  mediaOffsetMs = 0, active = true, previewContainer = null, previewTime = null, prepareExportDataset,
  job, queueRunning, onEnqueue, onBusyChange, onJobProgress, onJobResult}: OverlayExportProps & {
    job?: ExportJob;
    queueRunning?: boolean;
    onEnqueue?: (job: ExportJob) => void;
    onBusyChange?: (busy: boolean) => void;
    onJobProgress?: (progress: number | null) => void;
    onJobResult?: (result: QueueResult) => void;
  }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const timelineMetrics = useTimelineMetricClient(dataset);
  const previewMetricKey = useRef(Symbol());
  const navigationContainerRef = useRef<HTMLDivElement>(null);
  const nativeCanvasRef = useRef<HTMLCanvasElement>(null);
  const hudCanvasRef = useRef<HTMLCanvasElement>(null);
  const nativeHudRef = useRef<{id: string; ready: boolean} | null>(null);
  const nativePreviewRef = useRef<{id: string; ready: boolean; headroom: number; waitForFirstFrame: () => void} | null>(null);
  const nativeMinimapFrameRef = useRef<HTMLDivElement>(null);
  const publicMapRef = useRef<ReturnType<typeof createPublicBasemap> | null>(null);
  const mapFailureRef = useRef<string | null>(null);
  const trailRef = useRef<TrailPoint[]>([]);
  const navigationSurfaceRef = useRef<HTMLCanvasElement | null>(null);
  const navigationMapRef = useRef<maplibregl.Map | null>(null);
  const navigationBindingRef = useRef<(() => void) | null>(null);
  const previewFrameRef = useRef<AbortController | null>(null);
  const previewMapCleanup = useRef<(() => void) | null>(null);
  const cancelExportRef = useRef(false);
  const frameWaitRef = useRef<AbortController | null>(null);
  const offlineSessionRef = useRef<string | null>(null);
  const gpuSessionRef = useRef<string | null>(null);
  const startingExportRef = useRef(false);
  const offlineCancellationRef = useRef<Promise<void> | undefined>(undefined);
  const cancelActiveExport = useCallback(() => {
    cancelExportRef.current = true;
    frameWaitRef.current?.abort();
    const id = offlineSessionRef.current;
    if (id) {
      offlineCancellationRef.current ??= window.replaymod?.cancelOfflineExport(id).catch(() => {});
    }
    if (gpuSessionRef.current) void window.replaymod?.cancelGpuExport(gpuSessionRef.current).catch(() => {});
  }, []);
  const [cachedSettings, setSettings] = useCachedState<ExportSettings>("export-settings", { width: 1920, height: 1080, fps: 30, bitrate: 12, showStats: true, showMap: true, followSource: false });
  const settings = job?.settings ?? cachedSettings;
  const [selectingDestination, setSelectingDestination] = useState(false);
  const [headingLoadedFor, setHeadingLoadedFor] = useState<MediaSource | null>(null);
  const wantsPreviewHud = settings.showStats || settings.showMap;
  const [mediaHeading, setMediaHeading] = useState<{source: MediaSource; times: Float64Array; headings: Float64Array} | null>(null);
  useEffect(() => {
    if (!source || !window.replaymod?.loadMediaHeading) return;
    let current = true;
    void window.replaymod.loadMediaHeading(source.sourcePath).then(columns => {
      if (current) setMediaHeading({source, ...columns});
    }).catch(error => { if (current) console.warn("Video orientation unavailable", error); })
      .finally(() => { if (current) setHeadingLoadedFor(source); });
    return () => { current = false; };
  }, [source]);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isMapReady, setIsMapReady] = useState(false);
  const [mapFailure, setMapFailure] = useState<string | null>(null);
  const [nativePreviewFailed, setNativePreviewFailed] = useState(false);
  const [nativeHudFailed, setNativeHudFailed] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [activeEncoder, setActiveEncoder] = useState<string | null>(null);
  const [estimating, setEstimating] = useState(false);
  const [sampleEstimate, setSampleEstimate] = useState<{dataset: PointDataset; range: TimeBounds; settings: ExportSettings; source: MediaSource | null; mediaOffsetMs: number; bytes: number} | null>(null);
  const [exportError, setExportError] = useState("");
  const previewRef = useRef({dataset, range, settings, progress, active: active && !job, previewTime});
  previewRef.current = {dataset, range, settings, progress, active: active && !job, previewTime};
  const format = settings.format ?? "h264";
  const hdr10 = format === "hdr10";
  const composite = format !== "transparent";
  const platform = window.replaymod?.platform;
  const hardwareAvailable = composite && (platform === "darwin" || platform === "win32");
  const preferHardware = hardwareAvailable && settings.encoder !== "software";
  const gpuAvailable = format === "h264" && window.replaymod?.gpuExportAvailable === true;
  const amfAvailable = gpuAvailable && window.replaymod?.amfGpuExportAvailable === true;
  const amfSelected = amfAvailable && settings.encoder === "gpu-amf";
  const gpuSelected = hdr10 || amfSelected || gpuAvailable && settings.encoder === "gpu";
  const sourceBounds = videoTimeBounds(source);
  const previewTrailStart = Math.min(range[0], sourceBounds ? sourceBounds[0] + mediaOffsetMs : dataset.timeBounds[0]);
  const previewTrailEnd = Math.max(range[1], sourceBounds ? sourceBounds[1] + mediaOffsetMs : dataset.timeBounds[1]);
  const headingStart = sourceBounds ? sourceBounds[0] + mediaOffsetMs : undefined;
  const calibratedHeading = useMemo(() => mediaHeading && mediaHeading.source === source && headingStart !== undefined
    ? calibrateMediaHeading(movementDataset, mediaHeading.times, mediaHeading.headings, headingStart) : null,
  [movementDataset, mediaHeading, source, headingStart]);
  const headingAt = (time: number) => headingStart === undefined ? null : calibratedHeading?.(time - headingStart);
  const sourceDuration = source ? compositeSourceDuration(source) : null;
  const sourceStart = sourceBounds === null || sourceDuration === null ? null : sourceBounds[0] + mediaOffsetMs;
  const exportStart = composite && sourceStart !== null ? Math.max(range[0], sourceStart) : range[0];
  const exportEnd = composite && sourceStart !== null && sourceDuration !== null
    ? Math.min(range[1], sourceStart + sourceDuration * 1000) : range[1];
  const duration = composite && sourceStart === null ? 0 : Math.max(0, (exportEnd - exportStart) / 1000);
  const sourceVideo = source?.tracks.find(track => track.kind === "video");
  const hdr10Available = window.replaymod?.gpuExportAvailable === true;
  const hdr10MapAvailable = window.replaymod?.softwareNativeMapExportAvailable === true;
  const hdr10Ready = hdr10Available && sourceVideo?.hdr10 === true && (!settings.showMap || hdr10MapAvailable);
  const sourceSettings = sourceVideo?.width && sourceVideo.height ? {
    width: sourceVideo.width,
    height: sourceVideo.height,
    fps: Math.max(1, Math.min(120, Math.round(sourceVideo.frameRate ?? settings.fps))),
    bitrate: nearestBitrate(sourceVideo.bitrate),
  } : null;
  const exportSize = gpuSelected && sourceSettings ? sourceSettings : settings;
  const useConstantQuality = !gpuSelected && (settings.rateControl === "quality" || (settings.rateControl === undefined && !settings.followSource));
  const encodingPreset = settings.encodingPreset ?? (!composite && useConstantQuality ? "quality" : "balanced");
  const quality = crfPresets.find(preset => preset.value === settings.crf) ?? crfPresets[1];
  const crf = crfForFormat(quality, format);
  const targetBitrate = Math.round(settings.bitrate * 1_000_000);
  const autoNativeEligible = gpuAvailable && (settings.encoder === "auto" || settings.encoder === undefined) &&
    !useConstantQuality && targetBitrate >= 100_000 && targetBitrate <= 200_000_000 &&
    (sourceVideo?.codec === "h264" || sourceVideo?.codec === "hevc") && sourceSettings !== null &&
    exportSize.width === sourceSettings.width && exportSize.height === sourceSettings.height;
  const autoAmf = autoNativeEligible && amfAvailable &&
    (!settings.showMap || window.replaymod?.amfNativeMapExportAvailable === true);
  const autoNative = autoNativeEligible && (autoAmf || !settings.showMap || window.replaymod?.nativeMapExportAvailable === true);
  const ffmpegNative = composite && !gpuSelected && window.replaymod?.gpuExportAvailable === true &&
    sourceSettings !== null && (sourceVideo?.codec === "h264" || sourceVideo?.codec === "hevc") &&
    exportSize.width % 2 === 0 && exportSize.height % 2 === 0 && (useConstantQuality || targetBitrate >= 100_000 && targetBitrate <= 200_000_000) &&
    (!settings.showMap || window.replaymod.softwareNativeMapExportAvailable);
  const transparentNative = !composite && window.replaymod?.gpuExportAvailable === true &&
    exportSize.width % 2 === 0 && exportSize.height % 2 === 0 &&
    (useConstantQuality || targetBitrate >= 100_000 && targetBitrate <= 200_000_000) &&
    (!settings.showMap || window.replaymod.softwareNativeMapExportAvailable);
  const nativeMinimap = hdr10 && hdr10Ready || ffmpegNative || transparentNative || autoNative || (gpuSelected && (amfSelected
    ? window.replaymod?.amfNativeMapExportAvailable : window.replaymod?.nativeMapExportAvailable));
  const nativePreviewAvailable = window.replaymod?.softwareNativeMapExportAvailable === true && Boolean(window.replayMapTexture?.receive);
  const nativeRequired = window.replaymod?.nativeRenderingRequired === true;
  const hasOverlay = settings.showMap || settings.showStats;
  const nativeExportBlocked = nativeRequired && hasOverlay && (
    (dataset.nativeDatasetId === undefined && !prepareExportDataset) ||
    !(hdr10 ? hdr10Ready : gpuSelected ? sourceSettings && (!settings.showMap || nativeMinimap)
      : autoNative || ffmpegNative || transparentNative)
  );
  const browserExportMap = !nativeRequired && !gpuSelected && (!nativeMinimap || dataset.nativeDatasetId === undefined);
  const needsBrowserExportMap = browserExportMap &&
    (job || isSettingsOpen || progress !== null || startingExportRef.current);
  const needsBrowserMap = !nativeRequired && settings.showMap && (needsBrowserExportMap || !job && (!nativePreviewAvailable || nativePreviewFailed));
  const canStart = duration > 0 && !nativeExportBlocked && (hdr10 ? hdr10Ready && sourceSettings !== null : settings.showMap && browserExportMap ? isMapReady :
    transparentNative || (gpuSelected || autoNative || ffmpegNative
    ? sourceSettings !== null && (!settings.showMap || nativeMinimap || Boolean(window.replaymod?.settings.maptilerApiKey))
    : !settings.showMap || isMapReady));
  const currentSample = sampleEstimate?.dataset === dataset && sampleEstimate.range === range && sampleEstimate.settings === settings
    && sampleEstimate.source === source && sampleEstimate.mediaOffsetMs === mediaOffsetMs
    ? sampleEstimate.bytes : null;
  const audioBitrate = composite ? (source?.tracks.filter(track => track.kind === "audio").length ?? 0) * 192_000 : 0;
  const estimatedSize = useConstantQuality ? currentSample : duration * (targetBitrate + audioBitrate) / 8;
  const enqueueCurrent = async () => {
    if (!onEnqueue || !window.replaymod || selectingDestination || !canStart) return;
    const bridge = window.replaymod;
    const props = {dataset, movementDataset, range: [range[0], range[1]] as TimeBounds, apiKey, mapLanguage,
      scene: createExportScene(scene), source, mediaOffsetMs, prepareExportDataset};
    const unpin = pinExportDatasets(dataset.nativeDatasetId, movementDataset.nativeDatasetId);
    setSelectingDestination(true);
    setExportError("");
    let transferred = false;
    try {
      const destination = await bridge.selectExportDestination(source?.sourceName ?? "轨迹叠加", !composite);
      if (!destination) return;
      onEnqueue({props, settings: {...settings}, destination, controller: new AbortController(), release: () => {
        unpin();
        bridge.discardExportDestination(destination.id);
      }});
      transferred = true;
      setIsSettingsOpen(false);
    } catch (error) {
      setExportError(error instanceof Error ? error.message : "无法选择保存位置。");
    } finally {
      if (!transferred) unpin();
      setSelectingDestination(false);
    }
  };
  const updateSettings = (next: Partial<ExportSettings>) => setSettings({...settings, ...next});
  const applyFollowSource = (checked: boolean) => updateSettings({
    followSource: checked,
    ...(checked && sourceSettings ? sourceSettings : {}),
    rateControl: useConstantQuality ? "quality" : "bitrate",
  });
  useEffect(() => cancelActiveExport, [dataset, range, settings, source, mediaOffsetMs, cancelActiveExport]);
  useEffect(() => {
    if (!job) return;
    job.controller.signal.addEventListener("abort", cancelActiveExport);
    return () => job.controller.signal.removeEventListener("abort", cancelActiveExport);
  }, [job, cancelActiveExport]);
  useEffect(() => { onJobProgress?.(progress); }, [progress, onJobProgress]);

  const updateNavigationMap = (dataset: PointDataset, timestamp: number, value: ReturnType<typeof sample>, useBasemap = true, moveCamera = true, renderTrail = true) => {
    const map = useBasemap ? navigationMapRef.current : null;
    const zoom = 16.8 - Math.min(value.mapSpeed, 140) / 42;
    if (moveCamera) {
      map?.jumpTo({center: [value.longitude, value.latitude], bearing: value.course, zoom});
      map?.triggerRepaint();
    }
    if (!renderTrail) return;
    const trail = sampleTrail(dataset, timestamp, value);
    const center = maplibregl.MercatorCoordinate.fromLngLat([value.longitude, value.latitude]);
    const worldSize = 512 * 2 ** zoom;
    const angle = value.course * Math.PI / 180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    trailRef.current = trail.map(({time, longitude, latitude}) => {
      if (map) {
        const point = map.project([longitude, latitude]);
        return {x: point.x, y: point.y, time};
      }
      const point = maplibregl.MercatorCoordinate.fromLngLat([longitude, latitude]);
      const x = normalizeLongitudeDelta(longitude, value.longitude) / 360 * worldSize;
      const y = (point.y - center.y) * worldSize;
      return {x: MINIMAP_SIZE / 2 + x * cos + y * sin,
        y: MINIMAP_SIZE / 2 - x * sin + y * cos, time};
    });
  };

  const navigationCanvas = (showTrajectory: boolean, useBasemap = true) => {
    const map = useBasemap ? navigationMapRef.current : null;
    const canvas = navigationSurfaceRef.current ?? (navigationSurfaceRef.current = document.createElement("canvas"));
    return composeNavigationFrame(canvas, map, map ? publicMapRef.current : null, showTrajectory ? trailRef.current : undefined);
  };

  const waitNavigationFrame = (map: maplibregl.Map, signal: AbortSignal, immediate = false) =>
    waitForNavigationFrame(map, publicMapRef.current, () => mapFailureRef.current, signal, immediate);

  const syncNativeMinimapHDR = (visible: boolean) => {
    const native = nativePreviewRef.current;
    const {active, headroom} = getHDRState();
    const next = visible && active ? Math.max(1, Math.min(16, headroom)) : 1;
    if (native && native.headroom !== next) {
      native.headroom = next;
      window.replaymod?.setNativeMapHDRHeadroom(native.id, next);
    }
  };

  const requestPreview = async () => {
    const frame = previewRef.current;
    if (!frame.active || frame.progress !== null || startingExportRef.current || previewFrameRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const context = nativeRequired ? null : canvas.getContext("2d");
    if (!nativeRequired && !context) return;
    const timestamp = frame.previewTime ?? frame.range[0];
    if (!timelineMetrics) return;
    const controller = new AbortController();
    previewFrameRef.current = controller;
    const canDraw = () => {
      const latest = previewRef.current;
      return !controller.signal.aborted && !startingExportRef.current && latest.active && latest.progress === null
        && latest.dataset === frame.dataset && latest.settings === frame.settings
        && latest.range === frame.range && canvasRef.current === canvas;
    };
    try {
      const values = await timelineMetrics.request(previewMetricKey.current, {
        operation: frame.settings.showMap ? "mapFrameMetrics" : "frameMetrics", start: 0, end: 0, count: 1, times: Float64Array.of(timestamp),
      });
      // Playback can advance while native metrics are in flight. Finish this
      // sample for the same preview, then request the newest timestamp.
      if (!values || !canDraw()) return;
      const covered = values[1] === 1;
      const value = sample(frame.dataset, timestamp, values[0]);
      if (frame.settings.showMap && covered) {
        value.course = values[2];
        value.bearing = headingAt(timestamp) ?? value.course;
      }
      const hud = nativeHudRef.current;
      const showTrail = scene.current.visibility.trajectory;
      const zoom = 16.8 - Math.min(value.mapSpeed, 140) / 42;
      if (hud && hudCanvasRef.current) {
        const {speed, altitude, grade, bearing, course} = value;
        hudCanvasRef.current.style.visibility = covered && hud.ready ? "visible" : "hidden";
        window.replaymod?.updateNativeHud(hud.id, covered ? {
          timestamp, stats: frame.settings.showStats ? {speed, altitude, grade} : undefined,
          compass: frame.settings.showMap ? {bearing, course} : undefined,
          trail: frame.settings.showMap && showTrail ? {longitude: value.longitude, latitude: value.latitude, zoom} : undefined,
        } : null);
      }
      const appearance = hud?.ready ? {...frame.settings, showStats: false, nativeCompass: true} : frame.settings;
      const map = navigationMapRef.current;
      const nativeCanvas = nativeCanvasRef.current;
      const showNativeLayers = (visible: boolean) => {
        if (nativeMinimapFrameRef.current) nativeMinimapFrameRef.current.style.opacity = visible ? "1" : "0";
        if (nativeCanvas) nativeCanvas.style.visibility = visible ? "visible" : "hidden";
        if (canvas) canvas.style.visibility = visible ? "hidden" : "visible";
        syncNativeMinimapHDR(visible);
      };
      previewMapCleanup.current?.();
      previewMapCleanup.current = null;
      if (nativeRequired) {
        const visible = frame.settings.showMap && covered;
        const native = nativePreviewRef.current;
        showNativeLayers(Boolean(visible && native?.ready));
        canvas.style.visibility = "hidden";
        if (visible && native) {
          native.waitForFirstFrame();
          window.replaymod?.moveNativeMap(native.id, [value.longitude, value.latitude, zoom, value.course, 0]);
        }
        return;
      }
      if (!context) return;
      if (!frame.settings.showMap || !covered) {
        showNativeLayers(false);
        drawOverlay(context, covered, timestamp, appearance, null, value);
        return;
      }
      const drawLegacyTrail = showTrail && !hud?.ready;
      if (drawLegacyTrail) updateNavigationMap(frame.dataset, timestamp, value, false);
      const native = nativePreviewRef.current;
      if (native && nativeCanvas) {
        const paintNative = () => {
          if (!canDraw() || nativePreviewRef.current !== native) return;
          const direct = Boolean(previewContainer && native.ready && hud?.ready);
          showNativeLayers(direct);
          if (direct) return;
          const surface = navigationSurfaceRef.current ?? (navigationSurfaceRef.current = document.createElement("canvas"));
          const trail = drawLegacyTrail ? trailRef.current : undefined;
          drawOverlay(context, true, timestamp, appearance,
            composeNavigationFrame(surface, null, null, trail, native.ready ? nativeCanvas : undefined), value);
        };
        if (!native.ready || !hud?.ready) {
          nativeCanvas.addEventListener("native-map-frame", paintNative);
          previewMapCleanup.current = () => nativeCanvas.removeEventListener("native-map-frame", paintNative);
        }
        paintNative();
        native.waitForFirstFrame();
        window.replaymod?.moveNativeMap(native.id, [value.longitude, value.latitude, zoom, value.course, 0]);
        return;
      }
      showNativeLayers(false);
      drawOverlay(context, true, timestamp, appearance, navigationCanvas(drawLegacyTrail, false), value);
      if (!map || !publicMapRef.current) return;
      const pixelRatio = frame.settings.width / 1920;
      if (map.getPixelRatio() !== pixelRatio) map.setPixelRatio(pixelRatio);
      updateNavigationMap(frame.dataset, timestamp, value, true, true, drawLegacyTrail);
      const paintMap = () => {
        if (canDraw()) drawOverlay(context, true, timestamp, appearance, navigationCanvas(drawLegacyTrail), value);
      };
      map.on("render", paintMap);
      previewMapCleanup.current = () => { map.off("render", paintMap); };
    } catch (error) {
      if (!controller.signal.aborted) console.error("Preview metric calculation failed", error);
    } finally {
      if (previewFrameRef.current === controller) previewFrameRef.current = null;
      if (previewRef.current !== frame || canvasRef.current !== canvas) void requestPreview();
    }
  };
  const requestPreviewRef = useRef(requestPreview);
  requestPreviewRef.current = requestPreview;

  useEffect(() => {
    const bridge = window.replaymod;
    const canvas = hudCanvasRef.current;
    if (!active || !wantsPreviewHud || progress !== null || !canvas || !bridge?.openNativeHud || !window.replayMapTexture?.receive()) return;
    const id = `replay-hud-${crypto.randomUUID()}`;
    const hud = {id, ready: false};
    let current = true;
    canvas.id = id;
    canvas.style.visibility = "hidden";
    setNativeHudFailed(false);
    const received = () => {
      if (nativeHudRef.current !== hud || hud.ready) return;
      hud.ready = true;
      void requestPreviewRef.current();
    };
    const failed = () => {
      if (nativeHudRef.current !== hud) return;
      nativeHudRef.current = null;
      canvas.style.visibility = "hidden";
      setNativeHudFailed(true);
      void requestPreviewRef.current();
    };
    canvas.addEventListener("native-map-frame", received);
    canvas.addEventListener("native-map-failed", failed);
    let trajectoryVisible = scene.current.visibility.trajectory;
    const unsubscribe = scene.subscribe(({visibility}) => {
      if (trajectoryVisible === visibility.trajectory) return;
      trajectoryVisible = visibility.trajectory;
      void requestPreviewRef.current();
    });
    const clipped = clipOverlayDataset(dataset, previewTrailStart - 61_000, previewTrailEnd + 2_000);
    const trajectory = {timelineTimestamps: clipped.timelineTimestamps, timelineCoordinates: clipped.timelineCoordinates,
      processedMotion: clipped.processedMotion};
    void bridge.openNativeHud(id, trajectory).then(available => {
      if (!current) return;
      if (!available) { setNativeHudFailed(true); return; }
      nativeHudRef.current = hud;
      void requestPreviewRef.current();
    }).catch(error => {
      if (!current) return;
      setNativeHudFailed(true);
      console.warn("Native instrument preview unavailable", error);
    });
    return () => {
      current = false;
      unsubscribe();
      if (nativeHudRef.current === hud) nativeHudRef.current = null;
      canvas.style.visibility = "hidden";
      canvas.removeEventListener("native-map-frame", received);
      canvas.removeEventListener("native-map-failed", failed);
      bridge.closeNativeHud(id);
    };
  }, [active, dataset, scene, previewTrailStart, previewTrailEnd, previewContainer, progress !== null, wantsPreviewHud, settings.width, settings.height]);

  useEffect(() => {
    const bridge = window.replaymod;
    const canvas = nativeCanvasRef.current;
    if (!nativePreviewAvailable || !active || !settings.showMap || progress !== null || !canvas ||
        !bridge?.openNativeMap || !window.replayMapTexture?.receive()) return;
    let id: string | undefined;
    let firstFrameTimeout: ReturnType<typeof setTimeout> | undefined;
    let previous = scene.current;
    const annotationsFor = ({visibility, annotationGeometry}: ReplayScene["current"]) => visibility.annotations
      ? committedAnnotationGeometry(annotationGeometry) : {type: "FeatureCollection" as const, features: []};
    const failed = () => {
      if (!id) return;
      clearTimeout(firstFrameTimeout);
      bridge.closeNativeMap(id);
      id = undefined;
      nativePreviewRef.current = null;
      setNativePreviewFailed(true);
      delete canvas.dataset.nativeMinimap;
      canvas.style.visibility = "hidden";
      void requestPreviewRef.current();
    };
    const received = () => {
      const preview = nativePreviewRef.current;
      if (preview && preview.id === id && !preview.ready) {
        clearTimeout(firstFrameTimeout);
        preview.ready = true;
        canvas.dataset.nativeMinimap = "ready";
        if (nativeRequired) void requestPreviewRef.current();
      }
    };
    const open = () => {
      if (id) bridge.closeNativeMap(id);
      nativePreviewRef.current = null;
      const nextId = `replay-map-${crypto.randomUUID()}`;
      id = nextId;
      setNativePreviewFailed(false);
      canvas.id = nextId;
      delete canvas.dataset.nativeMinimap;
      const snapshot = scene.current;
      void bridge.openNativeMap(nextId, MINIMAP_SIZE, MINIMAP_SIZE, snapshot.visibility, annotationsFor(snapshot), true).then(available => {
        if (nextId !== id) return;
        if (!available) { failed(); return; }
        const preview = {id: nextId, ready: false, headroom: 1, waitForFirstFrame() {
          if (!preview.ready && firstFrameTimeout === undefined) firstFrameTimeout = setTimeout(failed, 20_000);
        }};
        nativePreviewRef.current = preview;
        const {visibility} = scene.current;
        if (visibility.roads !== snapshot.visibility.roads || visibility.buildings !== snapshot.visibility.buildings ||
            visibility.elevation !== snapshot.visibility.elevation) bridge.setNativeMapBasemapVisibility(nextId, visibility);
        if (snapshot.annotationGeometry !== scene.current.annotationGeometry || snapshot.visibility.annotations !== scene.current.visibility.annotations) {
          bridge.updateNativeMapAnnotations(nextId, annotationsFor(scene.current));
        }
        void requestPreviewRef.current();
      }).catch(error => {
        if (nextId !== id) return;
        console.warn("Native preview map unavailable", error);
        failed();
      });
    };
    canvas.addEventListener("native-map-frame", received);
    canvas.addEventListener("native-map-failed", failed);
    const unsubscribe = scene.subscribe(snapshot => {
      const old = previous;
      previous = snapshot;
      if (!id || nativePreviewRef.current?.id !== id) return;
      if (snapshot.visibility.roads !== old.visibility.roads || snapshot.visibility.buildings !== old.visibility.buildings ||
          snapshot.visibility.elevation !== old.visibility.elevation) bridge.setNativeMapBasemapVisibility(id, snapshot.visibility);
      if (snapshot.annotationGeometry !== old.annotationGeometry ||
          snapshot.visibility.annotations !== old.visibility.annotations) bridge.updateNativeMapAnnotations(id, annotationsFor(snapshot));
    });
    const stopWatchingHDR = watchDisplayHDR(() => syncNativeMinimapHDR(nativeMinimapFrameRef.current?.style.opacity === "1"));
    open();
    return () => {
      unsubscribe();
      stopWatchingHDR();
      clearTimeout(firstFrameTimeout);
      if (id) bridge.closeNativeMap(id);
      id = undefined;
      nativePreviewRef.current = null;
      delete canvas.dataset.nativeMinimap;
      canvas.style.visibility = "hidden";
      if (nativeMinimapFrameRef.current) nativeMinimapFrameRef.current.style.opacity = "0";
      canvas.removeEventListener("native-map-frame", received);
      canvas.removeEventListener("native-map-failed", failed);
    };
  }, [active, apiKey, mapLanguage, nativePreviewAvailable, nativeRequired, previewContainer, progress !== null, scene, settings.showMap]);

  useEffect(() => {
    const container = navigationContainerRef.current;
    if (!container || !apiKey || !active || !needsBrowserMap) return;
    const controller = new AbortController();
    let redrawTimer: ReturnType<typeof setInterval> | undefined;
    const reportFailure = (message: string | null) => {
      if (controller.signal.aborted) return;
      mapFailureRef.current = message;
      setMapFailure(message);
    };
    reportFailure(null);
    let map: maplibregl.Map;
    try {
      map = new maplibregl.Map({
        transformRequest: cachedMapRequest, container, interactive: false, attributionControl: false,
        canvasContextAttributes: { preserveDrawingBuffer: true },
        center: [0, 0], zoom: 15, fadeDuration: 0, bearingSnap: 0, pixelRatio: previewRef.current.settings.width / 1920,
        style: publicBasemapStyle(apiKey),
      });
    } catch (error) {
      container.replaceChildren();
      console.error("Minimap renderer initialization failed", error);
      reportFailure("无法初始化小地图。可关闭「轨迹小地图」后导出。");
      return;
    }
    navigationMapRef.current = map;
    map.on("error",event=>reportFailure(event.error?.message ?? "地图资源加载失败"));
    map.once("style.load", () => {
      const publicMap=createPublicBasemap(map,apiKey,controller.signal,{
        language: mapLanguage,
        buildingCacheLimitMB:window.replaymod?.settings.buildingCacheLimitMB,
        boundaries:false,
        onRaw:raw=>raw?.setVisible(scene.current.visibility.elevation),
      });
      publicMapRef.current=publicMap;
      void publicMap.ready.then(() => {
        if (controller.signal.aborted) return;
        setIsMapReady(true);
        map.redraw();
      }).catch(error=>reportFailure(String(error)));
      map.addSource("export-annotations", {type: "geojson", data: committedAnnotationGeometry(scene.current.annotationGeometry)});
      map.addLayer({id: "export-annotation-routes", type: "line", source: "export-annotations", paint: {"line-color": ["get", "color"], "line-width": 2}});
      const timeoutMessage = "小地图首帧加载超时。可关闭「轨迹小地图」后导出。";
      map.once("idle", () => {
        clearInterval(redrawTimer);
        if (mapFailureRef.current === timeoutMessage) reportFailure(null);
      });
      void requestPreviewRef.current();
      // The offscreen map may not receive animation frames while loading tiles.
      let remaining = 60_000;
      redrawTimer = setInterval(() => {
        const preview = previewRef.current;
        if ((startingExportRef.current || preview.progress !== null) && preview.settings.encoder === "gpu") return;
        remaining -= 100;
        if (remaining <= 0) {
          clearInterval(redrawTimer);
          if (!mapFailureRef.current) reportFailure(timeoutMessage);
        } else map.redraw();
      }, 100);
    });
    return () => { controller.abort(); clearInterval(redrawTimer); previewFrameRef.current?.abort(); previewMapCleanup.current?.(); previewMapCleanup.current = null; publicMapRef.current?.roads?.dispose(); publicMapRef.current?.buildings?.dispose(); publicMapRef.current=null; setIsMapReady(false); navigationMapRef.current = null; map.remove(); };
  }, [apiKey, active, mapLanguage, needsBrowserMap]);

  const bindNavigationScene = useCallback((renderScene: ReplayScene, engineAnnotations = false) => {
    navigationBindingRef.current?.();
    navigationBindingRef.current = null;
    const map = navigationMapRef.current;
    if (!map) return;
    const releaseChannels = registerMapStyleChannels(renderScene, map, "export/map", layer =>
      layer.id.startsWith("urban-transit-") ? "transit"
        : layer.id.startsWith("export-annotation-") ? engineAnnotations ? null : "annotations"
        : layer.type === "line" && /road|street|transport|bridge|tunnel|highway/i.test(layer.id) ? "roads" : null);
    const apply = () => {
      if (!map.getSource("export-annotations")) return;
      const publicMap=publicMapRef.current,visibility=renderScene.current.visibility;
      publicMap?.roads?.setVisible(visibility.roads);
      publicMap?.buildings?.setVisible(visibility.buildings);
      publicMap?.terrain?.setVisible(visibility.elevation);
      (map.getSource("export-annotations") as maplibregl.GeoJSONSource | undefined)?.setData(committedAnnotationGeometry(renderScene.current.annotationGeometry));
    };
    map.on("load", apply);
    let previous = renderScene.current;
    const unsubscribe = renderScene.subscribe(snapshot => {
      if (snapshot.annotationGeometry === previous.annotationGeometry && snapshot.visibility === previous.visibility) return;
      previous = snapshot;
      apply();
      if (!engineAnnotations) void requestPreviewRef.current();
    });
    apply();
    navigationBindingRef.current = () => { unsubscribe(); releaseChannels(); map.off("load", apply); };
  }, []);
  useEffect(() => {
    bindNavigationScene(scene);
    return () => { navigationBindingRef.current?.(); navigationBindingRef.current = null; };
  }, [scene, apiKey, active, mapLanguage, needsBrowserMap, bindNavigationScene]);

  useEffect(() => {
    if (!active || progress !== null) return;
    void requestPreviewRef.current();
  }, [dataset, movementDataset, range, settings, active, progress, previewTime, previewContainer, isMapReady, mediaHeading, mediaOffsetMs]);

  const exportOffline = async (estimate: boolean, controller: AbortController) => {
    const bridge = window.replaymod!;
    const exportDataset = prepareExportDataset ? await prepareExportDataset(settings.showMap ? MAP_TRAJECTORY_HZ : settings.fps, controller.signal) : dataset;
    try {
      controller.signal.throwIfAborted();
      if (!exportDataset) throw new Error("导出前无法准备高精度轨迹。");
      const fullPlan = new OfflineFramePlan({
        width: exportSize.width, height: exportSize.height, fps: settings.fps,
        ...(useConstantQuality ? {bitrate: 0, crf} : {bitrate: targetBitrate}),
        cpuUsed: encodingPresets[encodingPreset].cpuUsed,
        start: exportStart, end: exportEnd,
      });
      const sampleDurationMs = Math.min(1000, exportEnd - exportStart);
      const sampleStart = exportStart + (exportEnd - exportStart - sampleDurationMs) / 2;
      const plan = estimate && sampleDurationMs < exportEnd - exportStart
        ? new OfflineFramePlan({...fullPlan.options, start: sampleStart, end: sampleStart + sampleDurationMs})
        : fullPlan;
      let request: CompositeExportRequest | undefined;
      if (format !== "transparent" && source && sourceStart !== null) {
        request = {
          sourcePath: source.sourcePath, offsetSeconds: (plan.options.start - sourceStart) / 1000,
          codec: hdr10 ? "hevc" : format, hdr10,
          preferHardware, hardwareQuality: useConstantQuality ? quality.hardware : undefined,
        };
      }
      const nativeRequest: CompositeExportRequest | undefined = transparentNative
        ? {sourcePath: source?.sourcePath ?? "", offsetSeconds: 0, codec: "h264", transparentOverlay: true}
        : request;
      const useAutoNative = autoNative && (!hasOverlay || exportDataset.nativeDatasetId !== undefined);
      const useNativeFfmpeg = !useAutoNative && (ffmpegNative || transparentNative) && (!hasOverlay || exportDataset.nativeDatasetId !== undefined);
      if (nativeRequest && (estimate ? useNativeFfmpeg && useConstantQuality : gpuSelected || useAutoNative || useNativeFfmpeg)) {
        if (hasOverlay && exportDataset.nativeDatasetId === undefined) throw new Error("共享纹理导出需要原生轨迹数据。");
        const id = crypto.randomUUID();
        gpuSessionRef.current = id;
        const unsubscribe = bridge.onGpuExportProgress((session, progress) => {
          if (session === id && !controller.signal.aborted) setProgress(progress);
        });
        const cancel = () => { void bridge.cancelGpuExport(id).catch(() => {}); };
        controller.signal.addEventListener("abort", cancel, {once: true});
        const gpuPipeline = hdr10 ? "HDR10 · HEVC Main 10" : !useNativeFfmpeg && settings.showMap && !(amfSelected || autoAmf
          ? bridge.amfNativeMapExportAvailable : bridge.nativeMapExportAvailable) ? "D3D11 共享纹理" : "D3D11 原生导出";
        setActiveEncoder(`${gpuPipeline} · ${useNativeFfmpeg ? preferHardware ? "自动选择编码器" : "软件编码" : "硬件编码"}`);
        try {
          controller.signal.throwIfAborted();
          const result = await bridge.runGpuExport(id, plan.options, {...nativeRequest, gpuEncoder: useNativeFfmpeg ? "software" : amfSelected || autoAmf ? "amf" : undefined}, hasOverlay ? {
            trajectoryId: exportDataset.nativeDatasetId!,
            movement: settings.showMap ? mapCourseTrack(exportDataset, plan.options.start, plan.options.end) : undefined,
            visibility: scene.current.visibility,
            annotations: settings.showMap
              ? committedAnnotationGeometry(scene.current.annotationGeometry) : {type: "FeatureCollection", features: []},
            showStats: settings.showStats, showMap: settings.showMap,
            headingStart: settings.showMap ? headingStart : undefined,
          } : null, estimate, job?.destination.id);
          if (result) {
            if (estimate) {
              if (result.sampleBytes === undefined) throw new Error("原生试压未返回文件大小。");
              setSampleEstimate({dataset, range, settings, source, mediaOffsetMs,
                bytes: Math.round(result.sampleBytes * fullPlan.totalFrames / plan.totalFrames)});
              return;
            }
            const rate = result.videoBitsPerSecond;
            const bitrateText = rate === undefined || useConstantQuality ? "" :
              ` · 视频约 ${(rate / 1_000_000).toFixed(1)} Mbps（目标 ${targetBitrate / 1_000_000} Mbps）`;
            const backend = result.ffmpegHardware ? hardwareNames[result.ffmpegHardware]
              : result.encoder === "software" ? "软件编码" : result.encoder === "amf" ? "AMD AMF" : "Media Foundation";
            const message = `已保存：${result.path}（${gpuPipeline} · ${backend}${bitrateText}）`;
            setExportError(message);
            return {status: "已完成", message} as const;
          }
        } finally {
          unsubscribe();
          controller.signal.removeEventListener("abort", cancel);
          gpuSessionRef.current = null;
          setProgress(null);
        }
        return {status: "已取消"} as const;
      }
      if (nativeRequired && hasOverlay) throw new Error("当前设置无法使用 C++ 渲染叠层。请检查原生组件、视频格式和轨迹。");
      const session = await (estimate ? bridge.beginExportEstimate(plan.options, request) : bridge.beginOfflineExport(plan.options, request, job?.destination.id));
      if (!session) { setProgress(null); return {status: "已取消"} as const; }
      offlineSessionRef.current = session.id;
      const selectedEncoder = request ? (session.hardware ? `${hardwareNames[session.hardware]} 硬件编码` : "软件编码") : null;
      setActiveEncoder(selectedEncoder);
      if (cancelExportRef.current) controller.abort();
      // A dedicated canvas creates its context with the readback hint on the
      // first call and leaves the interactive preview untouched during export.
      const canvas = document.createElement("canvas");
      canvas.width = settings.width;
      canvas.height = settings.height;
      const context = canvas.getContext("2d", {willReadFrequently: true});
      const exportScene = createExportScene(scene), navigationMap = navigationMapRef.current;
      const navigationPixelRatio = navigationMap?.getPixelRatio();
      let annotationCapture: ReplayCanvasCapture | undefined;
      let capturedMap: {longitude: number; latitude: number; course: number; zoomSpeed: number; annotations: HTMLCanvasElement | null} | undefined;
      let annotationSnapshot: HTMLCanvasElement | undefined;
      let lastProgress = -Infinity;
      let sampleBytes: number | undefined;
      let frameIndex = -1;
      const atlas = request ? compositeOverlayAtlas(settings.width, settings.height) : null;
      const atlasCanvas = atlas ? new OffscreenCanvas(atlas.width, atlas.height) : null;
      const atlasContext = atlasCanvas?.getContext("2d", {willReadFrequently: true});
      const exportStarted = performance.now();
      let renderMs = 0, mapWaitMs = 0, readbackMs = 0, writeMs = 0, finalizeMs = 0;
      const exportMetrics = timelineMetricClientFor(exportDataset);
      const releaseMetrics = exportMetrics.retain();
      const batchKey = Symbol();
      const batchSize = 4096;
      const operation = settings.showMap ? "mapFrameMetrics" : "frameMetrics";
      const stride = frameMetricStride(operation);
      let metricBatch: Float64Array | undefined;
      let batchStart = -1;
      const frameMetrics = async (index: number) => {
        if (!metricBatch || index < batchStart || index >= batchStart + metricBatch.length / stride) {
          batchStart = index;
          const count = Math.min(batchSize, plan.totalFrames - index);
          metricBatch = await exportMetrics.request(batchKey,
            frameMetricQuery(plan.options.start, index, plan.options.fps, count, bridge.timelineFrameGrid, operation));
          controller.signal.throwIfAborted();
          if (!metricBatch) throw new Error("导出指标计算中断。");
        }
        const offset = (index - batchStart) * stride;
        return {speed: metricBatch[offset], covered: metricBatch[offset + 1] === 1, course: settings.showMap ? metricBatch[offset + 2] : 0, mapSpeed: settings.showMap ? metricBatch[offset + 3] : 0};
      };
      try {
        if (!context || (atlas && !atlasContext)) throw new Error("无法创建导出画布。");
        if (controller.signal.aborted) throw new Error("导出已取消。");
        bindNavigationScene(exportScene, settings.showMap);
        if (settings.showMap) {
          const container = navigationContainerRef.current;
          if (!container || !navigationMap) throw new Error("导航地图尚未就绪。");
          const pixelRatio = settings.width / 1920;
          navigationMap.setPixelRatio(pixelRatio);
          if (exportScene.current.visibility.annotations && exportScene.current.annotationGeometry.features.length) {
            annotationCapture = new ReplayCanvasCapture(container, exportScene, {width: MINIMAP_SIZE, height: MINIMAP_SIZE, metrics: false, pixelRatio});
          }
          // The shared Layer graph owns annotations for this export. Keep the
          // legacy preview path available and restore it when the session ends.
          if (navigationMap.getLayer("export-annotation-routes")) navigationMap.setLayoutProperty("export-annotation-routes", "visibility", "none");
        }
        await renderOfflineFrames(plan, exportScene.clock, controller.signal, {
          render: async work => {
            frameIndex = work.frame;
            const started = performance.now();
            const {speed, covered, course, mapSpeed} = await frameMetrics(work.frame);
            const value = sample(exportDataset, work.timestamp, speed, mapSpeed);
            let navigation = null, annotations = null;
            if (settings.showMap && covered) {
              value.course = course;
              value.bearing = headingAt(work.timestamp) ?? value.course;
              const map = navigationMapRef.current;
              if (!map) throw new Error("地图尚未就绪。");
              const zoomSpeed = Math.min(value.mapSpeed, 140);
              const sameView = capturedMap?.longitude === value.longitude && capturedMap.latitude === value.latitude
                && capturedMap.course === value.course && capturedMap.zoomSpeed === zoomSpeed;
              updateNavigationMap(exportDataset, work.timestamp, value, true, !sameView);
              if (sameView && capturedMap) {
                annotations = capturedMap.annotations;
              } else {
                const center = map.getCenter();
                exportScene.setMapViewState({longitude: center.lng, latitude: center.lat, zoom: map.getZoom(), bearing: map.getBearing(), pitch: map.getPitch()});
                const mapStarted = performance.now();
                [annotations] = await Promise.all([
                  annotationCapture?.capture(work.timestamp, work.frame, exportScene.current.mapViewState, controller.signal) ?? null,
                  waitNavigationFrame(map, controller.signal, true),
                ]);
                mapWaitMs += performance.now() - mapStarted;
                if (annotationCapture && !annotations) throw new FrameRenderError("annotations", "标注 GPU 帧未完成，导出已停止。");
                if (annotations) {
                  const snapshot = annotationSnapshot ?? (annotationSnapshot = document.createElement("canvas"));
                  if (snapshot.width !== annotations.width) snapshot.width = annotations.width;
                  if (snapshot.height !== annotations.height) snapshot.height = annotations.height;
                  const snapshotContext = snapshot.getContext("2d")!;
                  snapshotContext.globalCompositeOperation = "copy";
                  snapshotContext.drawImage(annotations, 0, 0);
                  annotations = snapshot;
                }
                capturedMap = {longitude: value.longitude, latitude: value.latitude, course: value.course, zoomSpeed, annotations};
              }
              navigation = navigationCanvas(exportScene.current.visibility.trajectory);
            }
            drawOverlay(context, covered, work.timestamp, settings, navigation, value, annotations);
            const readbackStarted = performance.now();
            renderMs += readbackStarted - started;
            if (atlas && atlasContext) {
              atlasContext.clearRect(0, 0, atlas.width, atlas.height);
              for (const {x, y, width, height, atlasX, atlasY} of atlas.regions) {
                atlasContext.drawImage(canvas, x, y, width, height, atlasX, atlasY, width, height);
              }
            }
            const pixels = atlas && atlasContext ? atlasContext.getImageData(0, 0, atlas.width, atlas.height).data
              : context.getImageData(0, 0, settings.width, settings.height).data;
            readbackMs += performance.now() - readbackStarted;
            return new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
          },
          encode: async (work, pixels) => {
            const started = performance.now();
            await bridge.writeOfflineExportFrame(session.id, work.segment, work.index, pixels);
            writeMs += performance.now() - started;
          },
          finishSegment: async segment => {
            const started = performance.now();
            const result = await bridge.finishOfflineExportSegment(session.id, segment);
            finalizeMs += performance.now() - started;
            sampleBytes = result.sampleBytes;
          },
          progress: value => {
            const now = performance.now();
            if (now - lastProgress >= 250 || value === 1) { setProgress(value); lastProgress = now; }
          },
        });
        const paths = await bridge.completeOfflineExport(session.id);
        if (estimate && sampleBytes !== undefined) {
          setSampleEstimate({dataset, range, settings, source, mediaOffsetMs, bytes: Math.round(sampleBytes * fullPlan.totalFrames / plan.totalFrames)});
        } else if (!estimate) {
          console.info(`[offline-export] complete frames=${plan.totalFrames} elapsed_ms=${Math.round(performance.now() - exportStarted)} render_ms=${Math.round(renderMs)} map_wait_ms=${Math.round(mapWaitMs)} readback_ms=${Math.round(readbackMs)} write_ms=${Math.round(writeMs)} finalize_ms=${Math.round(finalizeMs)}`);
          const message = `已保存：${paths[0]}${selectedEncoder ? `（${selectedEncoder}）` : ""}`;
          setExportError(message);
          return {status: "已完成", message} as const;
        }
      } catch (error) {
        if (!controller.signal.aborted && !cancelExportRef.current) {
          const stage = error instanceof FrameRenderError ? error.stage : "other";
          const seconds = (Math.max(0, frameIndex) / settings.fps).toFixed(3);
          console.error(`[offline-export] failed stage=${stage} frame=${frameIndex} seconds=${seconds}`);
          throw error;
        }
        return {status: "已取消"} as const;
      } finally {
        controller.abort();
        releaseMetrics();
        try { annotationCapture?.destroy(); } catch (error) { console.error("Export renderer cleanup failed", error); }
        await (offlineCancellationRef.current ?? bridge.cancelOfflineExport(session.id).catch(() => {}));
        offlineCancellationRef.current = undefined;
        if (navigationMapRef.current === navigationMap && navigationMap) {
          if (navigationPixelRatio !== undefined) navigationMap.setPixelRatio(navigationPixelRatio);
          bindNavigationScene(scene);
        }
        if (offlineSessionRef.current === session.id) offlineSessionRef.current = null;
        setProgress(null);
      }
    } finally {
      const id = exportDataset?.nativeDatasetId;
      if (id !== undefined && id !== dataset.nativeDatasetId) bridge.releaseNativeDataset(id);
    }
  };

  const exportVideo = async (estimate = false) => {
    if (progress !== null || startingExportRef.current || (!job && queueRunning)) return;
    if (job?.controller.signal.aborted) {
      onJobResult?.({status: "已取消"});
      return;
    }
    startingExportRef.current = true;
    onBusyChange?.(true);
    if (!estimate) setIsSettingsOpen(false);
    setEstimating(estimate);
    setActiveEncoder(null);
    previewFrameRef.current?.abort();
    previewMapCleanup.current?.();
    previewMapCleanup.current = null;
    cancelExportRef.current = false;
    const controller = new AbortController();
    frameWaitRef.current = controller;
    setExportError(""); setProgress(0);
    let result: QueueResult | undefined;
    try {
      if (!canStart || !window.replaymod) throw new Error("无法开始导出，请检查视频、导出区间和地图状态。");
      result = await exportOffline(estimate, controller);
    } catch (error) {
      const message = error instanceof Error ? error.message : "导出失败。";
      result = cancelExportRef.current ? {status: "已取消"} : {status: "失败", message};
      if (result.status === "失败") setExportError(message);
      cancelActiveExport();
      setProgress(null);
    } finally {
      if (frameWaitRef.current === controller) frameWaitRef.current = null;
      startingExportRef.current = false;
      setEstimating(false);
      onBusyChange?.(false);
      if (job) onJobResult?.(result ?? {status: "失败", message: "未返回导出结果。"});
    }
  };

  const startQueuedExport = useRef(exportVideo);
  startQueuedExport.current = exportVideo;
  const queuedStarted = useRef(false);
  const waitForHeading = Boolean(job && source && window.replaymod?.loadMediaHeading &&
    settings.showMap && browserExportMap && headingLoadedFor !== source);
  useEffect(() => {
    if (!job || queuedStarted.current || !canStart || waitForHeading) return;
    // Let React finish the mount and any StrictMode effect cleanup before starting work.
    const start = setTimeout(() => {
      if (job.controller.signal.aborted) return;
      queuedStarted.current = true;
      void startQueuedExport.current();
    }, 0);
    return () => clearTimeout(start);
  }, [job, canStart, waitForHeading]);
  const jobResultRef = useRef(onJobResult);
  jobResultRef.current = onJobResult;
  useEffect(() => {
    if (!job) return;
    const cancelBeforeStart = () => {
      if (!queuedStarted.current) jobResultRef.current?.({status: "已取消"});
    };
    const timeout = setTimeout(() => {
      if (!queuedStarted.current) jobResultRef.current?.({status: "失败", message: mapFailureRef.current ?? "导出准备超时。"});
    }, 60_000);
    job.controller.signal.addEventListener("abort", cancelBeforeStart);
    return () => {
      clearTimeout(timeout);
      job.controller.signal.removeEventListener("abort", cancelBeforeStart);
    };
  }, [job]);

  if (job) return createPortal(<div ref={navigationContainerRef} className="navigation-map-renderer"
    style={{width: MINIMAP_SIZE, height: MINIMAP_SIZE}} aria-hidden="true"/>, document.body);

  return <section className="overlay-export">
    {/* Keep fixed-size renderers outside hidden workspace pages. */}
    {createPortal(<div ref={navigationContainerRef} className="navigation-map-renderer" style={{width: MINIMAP_SIZE, height: MINIMAP_SIZE}} aria-hidden="true" />, document.body)}
    {previewContainer ? createPortal(<div ref={nativeMinimapFrameRef} className="native-minimap-frame"
      style={{width: `min(100cqw, calc(100cqh * ${settings.width / settings.height}))`,
        aspectRatio: `${settings.width} / ${settings.height}`, opacity: 0}} aria-hidden="true">
      <canvas ref={nativeCanvasRef} className="native-minimap-layer" width={MINIMAP_SIZE} height={MINIMAP_SIZE}
        style={{visibility: "hidden"}}/>
      <canvas className="native-minimap-layer" data-native-hdr-output hidden/>
    </div>, previewContainer) : <canvas ref={nativeCanvasRef} width={MINIMAP_SIZE} height={MINIMAP_SIZE} hidden/>}
    {previewContainer && createPortal(<canvas ref={hudCanvasRef} width={settings.width} height={settings.height}
      data-native-hud="" aria-hidden="true" style={{visibility: "hidden"}}/>, previewContainer)}
    {previewContainer ? createPortal(<canvas ref={canvasRef} width={settings.width} height={settings.height} aria-label="仪表与小地图预览"/>,previewContainer) : <canvas ref={canvasRef} width={settings.width} height={settings.height} hidden/>}
    <button type="button" title={progress === null ? "设置输出格式、编码器和画面叠层" : "停止当前导出任务"} onClick={progress === null ? () => setIsSettingsOpen(true) : cancelActiveExport}>
      {progress === null ? "导出..." : `取消${estimating ? "估算" : "导出"}${progress === 1 ? "" : ` ${Math.min(99, Math.round(progress * 100))}%`}`}
    </button>
    {nativeRequired && active && previewContainer && progress === null && (
      (settings.showMap && (!nativePreviewAvailable || nativePreviewFailed)) ||
      (wantsPreviewHud && (!gpuAvailable || nativeHudFailed))
    ) && <span role="status">部分叠层的 C++ 预览不可用。</span>}
    {duration > 0 && <span>{composite ? "合成视频" : "透明叠加"} {duration.toFixed(1)} 秒 · {exportSize.width}×{exportSize.height} / {settings.fps}fps · {estimatedSize !== null ? `预计 ${formatBytes(estimatedSize)}` : preferHardware ? "按画质压制" : `按画质压制 · CRF ${crf}`}</span>}
    <p role="status">{progress === 1 ? (estimating ? "正在完成试压…" : "正在收尾并保存视频…") :
      progress !== null ? activeEncoder : exportError}</p>
    {isSettingsOpen && createPortal(<div className="export-dialog-backdrop" role="presentation" onMouseDown={() => setIsSettingsOpen(false)}>
      <div className="export-dialog" role="dialog" aria-modal="true" aria-label="导出设置" onMouseDown={(event) => event.stopPropagation()}>
        <h2>导出设置</h2>
        <label title={gpuSelected ? "共享纹理使用原片分辨率" : "设置成片的画面尺寸"}>分辨率{gpuSelected ? <span>{sourceSettings ? `原片 ${sourceSettings.width}×${sourceSettings.height}` : "等待原片"}</span> : <select value={`${settings.width}x${settings.height}`} onChange={(event) => {
          const [width, height] = event.target.value.split("x").map(Number); updateSettings({ width, height, followSource: false });
        }}><option value="1280x720">HD 1280×720</option><option value="1920x1080">Full HD 1920×1080</option><option value="3840x2160">4K 3840×2160</option></select>}</label>
        <label title="每秒输出的画面帧数">帧率<select value={settings.fps} onChange={(event) => updateSettings({ fps: Number(event.target.value), followSource: false })}>{[24, 30, 60].map((value) => <option key={value}>{value}</option>)}</select></label>
        <label title="MP4 将叠层合入视频，透明 WebM 可在剪辑软件中单独叠加">导出格式<select value={format} onChange={(event) => updateSettings({format: event.target.value as ExportSettings["format"]})}>
          <option value="h264">合成 MP4 · H.264</option>
          <option value="hevc">合成 MP4 · H.265</option>
          {(hdr10Available || hdr10) && <option value="hdr10">合成 MP4 · HDR10</option>}
          <option value="transparent">仅透明叠加 · WebM</option>
        </select></label>
        {hardwareAvailable && !hdr10 && <label title="自动优先硬件编码，D3D11 选项使用 GPU 共享纹理合成">编码器<select value={amfSelected ? "gpu-amf" : gpuSelected ? "gpu" : preferHardware ? "auto" : "software"} onChange={event => {
          updateSettings({encoder: event.target.value as ExportSettings["encoder"]});
        }}><option value="auto">自动 · 优先硬件编码</option><option value="software">软件编码</option>
          {gpuAvailable && <option value="gpu">D3D11 · Media Foundation</option>}
          {amfAvailable && <option value="gpu-amf">D3D11 · AMD AMF</option>}</select></label>}
        {hdr10 ? <p role="status">{!hdr10Available ? "当前构建缺少 Windows 原生导出组件。"
          : !sourceVideo?.hdr10 ? "请载入 PQ、BT.2020 和有限范围的十位原片。"
          : settings.showMap && !hdr10MapAvailable ? "带小地图的 HDR10 导出需要原生地图组件。" : "HDR10 使用原片分辨率和目标码率。"}</p>
          : gpuSelected && <p role="status">共享纹理导出使用原片分辨率和目标码率。</p>}
        {composite && (sourceStart === null || duration === 0 || exportStart !== range[0] || exportEnd !== range[1]) &&
          <p role="status">{sourceStart === null ? "合成需要载入带时间对齐的原视频。" : duration === 0 ? "导出区间与原视频没有重叠。" : `将合成导出区间与原视频重叠的 ${duration.toFixed(1)} 秒。`}</p>}
        <label title={preferHardware ? "只在回退到软件编码时生效" : "调整软件编码速度和压缩效率"}>{preferHardware ? "软件回退预设" : "压制预设"}<select value={encodingPreset} onChange={(event) => {
          const value = event.target.value as keyof typeof encodingPresets;
          updateSettings({ encodingPreset: value });
        }}>{Object.entries(encodingPresets).map(([value, {label}]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label title={gpuSelected ? "共享纹理导出使用目标码率" : "按画质控制清晰度，按目标码率估算文件大小"}>压制模式<select disabled={gpuSelected} value={useConstantQuality ? "quality" : "bitrate"} onChange={(event) => {
          const rateControl = event.target.value === "quality" ? "quality" : "bitrate";
          updateSettings({
            rateControl,
            ...(rateControl === "bitrate" && settings.followSource && sourceSettings ? {bitrate: sourceSettings.bitrate} : {}),
          });
        }}><option value="quality">{preferHardware ? "按画质" : "按画质（CRF）"}</option><option value="bitrate">按目标码率</option></select></label>
        {useConstantQuality
          ? <label title="画质越高，文件通常越大">视频画质<select value={quality.value} onChange={(event) => updateSettings({ crf: Number(event.target.value) })}>
            {crfPresets.map(preset => <option key={preset.value} value={preset.value}>{preset.label}{preferHardware ? "" : ` · CRF ${crfForFormat(preset, format)}`}</option>)}
          </select></label>
          : <label title="设定每秒视频数据量的目标值，实际值取决于编码器">视频码率<select value={settings.bitrate} onChange={(event) => updateSettings({ bitrate: Number(event.target.value), followSource: false })}>{[6, 12, 24, 48].map((value) => <option key={value} value={value}>{value} Mbps</option>)}</select></label>}
        <label className="check-row" title="沿用原片分辨率和帧率，目标码率模式下也沿用原片的近似码率"><input type="checkbox" disabled={!sourceSettings} checked={settings.followSource} onChange={(event) => applyFollowSource(event.target.checked)} />遵从原视频设置{sourceSettings ? `（${sourceSettings.width}×${sourceSettings.height} · ${sourceSettings.fps}fps）` : "（未载入视频）"}</label>
        <div className="export-estimate">
          预计文件大小：<strong>{estimatedSize === null ? "待估算" : `约 ${formatBytes(estimatedSize)}`}</strong>
          <small>{useConstantQuality ? "试压区间中部最多 1 秒，按帧数推算。画面变化大时误差也会更大。" : gpuSelected
            ? "按目标码率估算，实际文件大小取决于硬件编码器。"
            : "按导出区间和目标码率估算。"}</small>
          {useConstantQuality && <button type="button" title={estimating ? "停止当前试压" : "试压区间中的一小段，估算整段文件大小"} disabled={!estimating && (queueRunning || progress !== null || !canStart)}
            onClick={estimating ? cancelActiveExport : () => void exportVideo(true)}>
            {estimating ? (progress === 1 ? "取消估算" : `取消估算 ${Math.min(99, Math.round((progress ?? 0) * 100))}%`) : "试压估算"}
          </button>}
          {useConstantQuality && (estimating ? activeEncoder : exportError) && <small role="status">{estimating ? activeEncoder : exportError}</small>}
        </div>
        <label className="check-row" title="在预览和成片上显示时间、速度、海拔和坡度"><input type="checkbox" checked={settings.showStats} onChange={(event) => updateSettings({ showStats: event.target.checked })} />时间 / 速度 / 海拔 / 坡度</label>
        <label className="check-row" title="在预览和成片上显示道路底图、轨迹和方向箭头"><input type="checkbox" checked={settings.showMap} onChange={(event) => updateSettings({ showMap: event.target.checked })} />轨迹小地图</label>
        {nativeExportBlocked && <p role="status">当前视频、轨迹和编码设置无法使用 C++ 叠层导出。</p>}
        {settings.showMap && !nativeExportBlocked && (nativeMinimap
          ? !window.replaymod?.settings.maptilerApiKey && <p role="status">小地图将绘制轨迹和方向。配置地图服务后可加入道路底图。</p>
          : gpuSelected
          ? !window.replaymod?.settings.maptilerApiKey && <p role="status">小地图导出缺少地图配置。</p>
          : (mapFailure || !isMapReady) && <p role="status">{mapFailure ?? "正在加载道路地图…"}</p>)}
        <div className="dialog-actions">
          <button type="button" title="关闭设置窗口，保留已选设置" onClick={() => setIsSettingsOpen(false)}>关闭</button>
          <button type="button" title="选择保存位置，保存当前导出设置到队列"
            disabled={selectingDestination || !canStart} onClick={() => void enqueueCurrent()}>加入队列</button>
          <button type="button" title="选择保存位置，导出当前区间" disabled={queueRunning || selectingDestination || progress !== null || !canStart} onClick={() => void exportVideo()}>导出</button>
        </div>
      </div>
    </div>, document.body)}
  </section>;
}
