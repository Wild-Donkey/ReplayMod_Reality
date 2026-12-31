import { useTimelineMetricClient } from "../features/timeline/TimelineMetricClient";
import { isEditableTarget } from "../shared/keyboard";
import {motionInputPoints, withProcessedTrajectory} from "../features/timeline/processedTrajectory";
import type { AppliedMotionResult } from "../../shared/mediaAlignment";
import {LocalSpeechModels} from "../features/audio/LocalSpeechModels";
import { AudioTextEditor } from "../features/audio/AudioTextEditor";
import {VideoPreview, videoTimeBounds} from "../features/export/VideoPreview";
import { HDRSettings } from "../features/settings/HDRSettings";
import { defaultTimelineMetrics, type TimelineMetricsSettings } from "../features/timeline/metrics";
import { useCachedState, readCached, writeCached, cacheError } from "../shared/cache";
import type { AnnotationProject, MapCoordinate } from "../../../../../packages/data/src";
import type { TerrainProfilePoint } from "../features/map/elevation";
import { DEFAULT_CACHE_LIMIT_MB, type AppSettings, type MapLanguage } from "../../shared/settings";
import { AnnotationPanel } from "../features/annotations/AnnotationPanel";
import { ElevationProfile } from "../features/annotations/ElevationProfile";
import { emptyAnnotations, parseAnnotationProject, serializeAnnotationProject } from "../features/annotations/annotations";
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PointDataset, TimeBounds } from "../../../../../packages/data/src";
import type { MediaSource, SubtitleTrack } from "../../../../../packages/media/src";
import { MapTokenSetup, MapViewport } from "../features/map/MapViewport";
import { ExportWorkspace } from "../features/export/OverlayExport";
import { releaseExportableDataset } from "../features/export/exportDatasetPins";
import { SubtitleEditor } from "../features/subtitles/SubtitleEditor";
import { MediaAlignmentPanel } from "../features/timeline/MediaAlignmentPanel";
import { alignedMediaStart } from "../../shared/mediaAlignment";
import { AstronomyPanel, AstronomyTimeline } from "../features/astronomy/AstronomyPanel";
import {
  observationDay, observationNow, observationStart, skyDirections, sunVector,
  type AstronomyMapState, type ObservationPoint,
} from "../features/astronomy/astronomy";
import { FlightPanel } from "../features/flights/FlightPanel";
import { defaultAstronomyLayerVisibility, defaultLayerVisibility, renderLayerLabels, type LayerVisibility, type RenderLayerId } from "../render-engine/LayerVisibility";
import { centerTimelineRange } from "../features/timeline/gestures";
import { Timeline } from "../features/timeline/Timeline";
import { ReplayScene } from "../render-engine/ReplayScene";
import { ReplayPlayback } from "../render-engine/ReplayPlayback";
import { compileAnnotationGeometry } from "../render-engine/AnnotationGeometry";
import { ReplayRenderSurface } from "../render-engine/ReplayRenderSurface";
import { TrajectoryBuffer } from "../render-engine/buffers/TrajectoryBuffer";
import type { FlightRouteSegment } from "../features/map/flights";

type WorkspaceTab = "annotations" | "sources" | "flights" | "astronomy" | "export" | "settings";
type MapTab = Exclude<WorkspaceTab, "sources" | "export">;
const legacyLayerVisibility = readCached("render-layer-visibility", defaultLayerVisibility);
const initialPageLayers: Record<MapTab, Partial<LayerVisibility>> = {
  annotations: legacyLayerVisibility,
  flights: legacyLayerVisibility,
  settings: legacyLayerVisibility,
  astronomy: defaultAstronomyLayerVisibility,
};
const tabs: {id: WorkspaceTab; label: string; path: string}[] = [
  {id: "annotations", label: "地图标注", path: "M12 21s7-6.2 7-12a7 7 0 1 0-14 0c0 5.8 7 12 7 12Z M15 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0"},
  {id: "sources", label: "视频与导出", path: "M3 7h7l2 2h9v11H3Z M3 7V4h7l2 3 M10 12l5 3-5 3Z"},
  {id: "flights", label: "航行", path: "M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5Z"},
  {id: "astronomy", label: "天文", path: "M12 2l1.9 6.1L20 10l-6.1 1.9L12 18l-1.9-6.1L4 10l6.1-1.9L12 2Z M19 15v6 M16 18h6 M5 16v4 M3 18h4"},
  {id: "settings", label: "设置", path: "M4 6h16 M4 12h16 M4 18h16 M8 3v6 M16 9v6 M10 15v6"},
];

const PanelHeader = ({
  title,
  action,
  onAction,
}: {
  title: string;
  action?: string;
  onAction?: () => void;
}) => (
  <header className="panel-header">
    <span>{title}</span>
    {action && (
      <button
        className="icon-button"
        type="button"
        aria-label={action}
        onClick={onAction}
      >
        {action}
      </button>
    )}
  </header>
);

export function App() {
  const [pageLayers, setPageLayers] = useCachedState("render-layer-visibility-by-page", initialPageLayers);
  const replaySceneRef = useRef<ReplayScene | null>(null);
  if (!replaySceneRef.current) replaySceneRef.current = new ReplayScene();
  const replayScene = replaySceneRef.current;
  const syncReplayMapView = useCallback((viewState: import("../render-engine/ReplayCamera").ReplayCamera) => {
    replayScene.setMapViewState(viewState);
  }, [replayScene]);
  const syncReplayTimelineHover = useCallback((timestamp: number | null) => {
    if (replayScene.clock.current.time === null) replayScene.setCursorTime("timeline", timestamp);
  }, [replayScene]);
  const [mapLegendContainer, setMapLegendContainer] = useState<HTMLDivElement | null>(null);
  const [timelineMetrics] = useCachedState<TimelineMetricsSettings>("timeline-metrics", defaultTimelineMetrics);
  const [activeTab, setActiveTab] = useCachedState<WorkspaceTab>("workspace-tab", "annotations");
  const mediaActive = activeTab === "sources" || activeTab === "export";
  const [previewHost,setPreviewHost] = useState<HTMLDivElement|null>(null);
  useEffect(()=>{if(activeTab === "export")setActiveTab("sources");},[activeTab,setActiveTab]);
  const astronomyActive = activeTab === "astronomy";
  const layerPage = mediaActive ? "annotations" : activeTab;
  const activeLayerVisibility = pageLayers[layerPage] ?? initialPageLayers[layerPage];
  const layerDefaults = astronomyActive ? defaultAstronomyLayerVisibility : defaultLayerVisibility;
  const resolvedLayerVisibility = useMemo(() => ({...layerDefaults, ...activeLayerVisibility}), [layerDefaults, activeLayerVisibility]);
  useEffect(() => replayScene.setVisibility(resolvedLayerVisibility), [replayScene, resolvedLayerVisibility]);
  const setLayerVisible = (id: RenderLayerId, visible: boolean) => {
    const next = {...resolvedLayerVisibility, [id]: visible};
    setPageLayers(previous => ({...previous, [layerPage]: next}));
    // Saved-project exports use the map annotations page's layer settings.
    if (layerPage === "annotations") writeCached("render-layer-visibility", next);
  };
  const [observationOffset, setObservationOffset] = useState(() => -new Date().getTimezoneOffset());
  const [observationClock, setObservationClock] = useState(() => observationNow(observationOffset));
  const [observationPoint, setObservationPoint] = useState<ObservationPoint | null>(null);
  const dayStart = observationStart(observationClock.date, observationOffset);
  const skyDay = useMemo(() => astronomyActive && observationPoint
    ? observationDay(observationPoint, dayStart) : null, [astronomyActive, observationPoint, dayStart]);
  const astronomyMap = useMemo<AstronomyMapState | null>(() => {
    if (!astronomyActive) return null;
    const time = new Date(dayStart + observationClock.minute * 60_000);
    return {
      point: observationPoint,
      sun: sunVector(time),
      directions: skyDay ? skyDirections(time, skyDay.observer) : null,
      events: skyDay?.events ?? [],
    };
  }, [astronomyActive, dayStart, observationClock.minute, observationPoint, skyDay]);
  const setObservationMinute = (minute: number) => setObservationClock(clock => ({ ...clock, minute }));
  const [leftPanelCollapsed, setLeftPanelCollapsed] = useCachedState("left-panel-collapsed", false);
  const [bottomPanelCollapsed, setBottomPanelCollapsed] = useCachedState("bottom-panel-collapsed", false);
  useEffect(() => { if (bottomPanelCollapsed) replayScene.setCursor(null); }, [bottomPanelCollapsed, replayScene]);
  const [keyDraft, setKeyDraft] = useState("");
  const [settingsStatus, setSettingsStatus] = useState("");
  const [annotations, setAnnotations] = useState<AnnotationProject>(emptyAnnotations());
  const [annotationsReady,setAnnotationsReady] = useState(false);
  const [annotationStatus,setAnnotationStatus] = useState("正在载入地图标注…");
  const [annotationSelectedId,setAnnotationSelectedId] = useCachedState<string|null>("annotationSelectedId", null);
  const [annotationFocus,setAnnotationFocus] = useState<{id:string;sequence:number}|null>(null);
  const syncElevationHover = useCallback((coordinate: TerrainProfilePoint | null) => {
    replayScene.setCursor(coordinate ? {
      source: "elevation", timestamp: null, trajectoryIndex: null,
      coordinate: [coordinate[0], coordinate[1]],
    } : null);
  }, [replayScene]);
  const [annotationElevationProfile,setAnnotationElevationProfile] = useState<TerrainProfilePoint[]|null|undefined>(undefined);
  const selectedRoute = annotations.nodes.find(node => node.id === annotationSelectedId && node.kind === "route");
  useEffect(()=>{replayScene.setCursor(null);},[annotationSelectedId, replayScene]);
  const [drawMode,setDrawMode] = useCachedState<"select"|"point"|"route">("drawMode", "select");
  const [draftCoordinates,setDraftCoordinates] = useCachedState<MapCoordinate[]>("draftCoordinates", []);
  useEffect(() => {
    replayScene.setAnnotationGeometry(compileAnnotationGeometry(annotations, annotationSelectedId, draftCoordinates));
  }, [annotations, annotationSelectedId, draftCoordinates, replayScene]);
  useEffect(()=>{
    let active=true;
    if(!window.replaymod){setAnnotationStatus("请在桌面应用中打开地图标注");return;}
    window.replaymod.loadAnnotations().then(file=>{
      if(!active)return;
      if(file)setAnnotations(parseAnnotationProject(file.content,file.name));
      setAnnotationsReady(true);setAnnotationStatus("地图标注已载入");
    }).catch((e:unknown)=>{if(active)setAnnotationStatus(`载入失败：${e instanceof Error?e.message:String(e)}`);});
    return()=>{active=false;};
  },[]);
  useEffect(()=>{
    if(!annotationsReady)return;
    let active=true;setAnnotationStatus("有更改，等待保存…");
    const timer=window.setTimeout(()=>{
      window.replaymod!.saveAnnotations(serializeAnnotationProject(annotations)).then(()=>{if(active)setAnnotationStatus("已自动保存到本机");}).catch((e:unknown)=>{if(active)setAnnotationStatus(`保存失败：${e instanceof Error?e.message:String(e)}`);});
    },600);
    return()=>{active=false;window.clearTimeout(timer);};
  },[annotations,annotationsReady]);
  const selectAnnotation = (id:string|null) => {
    setAnnotationSelectedId(id);
    setCurrentTime(null);
    if(!id)replayScene.setCursor(null);
  };
  const focusAnnotation = (id:string) => setAnnotationFocus({id,sequence:Date.now()});
  const addAnnotation = (coordinates:MapCoordinate[],kind:"point"|"route") => {
    if(!annotationsReady)return;
    const selected=annotations.nodes.find(n=>n.id===annotationSelectedId);
    const id=crypto.randomUUID();
    setAnnotations(p=>({...p,nodes:[...p.nodes,{id,parentId:selected?.kind==="folder"?selected.id:selected?.parentId??null,kind,name:kind==="point"?"新建地标":"新建路线",description:"",visible:true,open:false,coordinates,color:"#55cfff"}]}));
    setAnnotationSelectedId(id);setDraftCoordinates([]);setDrawMode("select");
  };
  const finishRoute = () => {if(draftCoordinates.length>=2)addAnnotation(draftCoordinates,"route");};
  const [mediaSource, setMediaSource] = useState<MediaSource | null>(null);
  const [mediaOpenVersion, setMediaOpenVersion] = useState(0);
  const [showVideo, setShowVideo] = useState(true);
  const [alignmentPreviewOffset, setAlignmentPreviewOffset] = useState(0);
  const mediaRange = useMemo(() => mediaActive ? videoTimeBounds(mediaSource) : null, [mediaActive, mediaSource]);
  const [rawPointDataset, setPointDataset] = useState<PointDataset | null>(null);
  const previousNativeDataset = useRef<number | undefined>(undefined);
  const nativeDatasetId = rawPointDataset?.nativeDatasetId;
  useEffect(() => {
    const previous = previousNativeDataset.current;
    previousNativeDataset.current = nativeDatasetId;
    if (previous !== undefined && previous !== nativeDatasetId) releaseExportableDataset(previous);
  }, [nativeDatasetId]);
  const [motionGps,setMotionGps]=useState<{raw:PointDataset;path:string;result:AppliedMotionResult}|null>(null);
  const previousNativeMotion = useRef<number | undefined>(undefined);
  const nativeMotionId = motionGps && "nativeDatasetId" in motionGps.result ? motionGps.result.nativeDatasetId : undefined;
  useEffect(() => {
    const previous = previousNativeMotion.current;
    previousNativeMotion.current = nativeMotionId;
    if (previous !== undefined && previous !== nativeMotionId) releaseExportableDataset(previous);
  }, [nativeMotionId]);
  const [derivedMotion, setDerivedMotion] = useState<{request: NonNullable<typeof motionGps>; dataset: PointDataset} | null>(null);
  useEffect(() => {
    if (!motionGps || motionGps.raw !== rawPointDataset || motionGps.path !== mediaSource?.sourcePath) {
      setDerivedMotion(null);
      return;
    }
    let current = true;
    void withProcessedTrajectory(motionGps.raw, motionGps.result).then(dataset => {
      if (current) setDerivedMotion({request: motionGps, dataset});
    }).catch(error => {
      if (current) console.error("Unable to apply native trajectory columns", error);
    });
    return () => { current = false; };
  }, [motionGps, rawPointDataset, mediaSource?.sourcePath]);
  const pointDataset = rawPointDataset && motionGps && derivedMotion?.request === motionGps &&
    motionGps.raw === rawPointDataset && motionGps.path === mediaSource?.sourcePath &&
    (mediaActive || motionGps.result.videoStartSeconds === mediaSource.creationTimeSeconds)
      ? derivedMotion.dataset : rawPointDataset;
  const gpsInputRef=useRef<{raw:PointDataset|null;path:string|null}>({raw:rawPointDataset,path:null});
  const [flightRoutes, setFlightRoutes] = useState<readonly (readonly [number, number])[][]>([]);
  const [flightRouteSegments, setFlightRouteSegments] = useState<readonly FlightRouteSegment[]>([]);
  const [flightAirports, setFlightAirports] = useState<readonly (readonly [number, number])[]>([]);
  useEffect(() => {
    setFlightRoutes([]);
    setFlightRouteSegments([]);
    setFlightAirports([]);
  }, [rawPointDataset, replayScene]);
  useEffect(() => {
    replayScene.setTrajectory(pointDataset
      ? TrajectoryBuffer.fromPointDatasetWithFlightRoutes(pointDataset, flightRouteSegments)
      : null);
  }, [pointDataset, flightRouteSegments, replayScene]);
  const [currentTime, displayCurrentTime] = useState<number | null>(() => readCached("currentTime", null));
  const mediaOffsetMs = mediaRange ? Math.round(alignmentPreviewOffset * 1000) : 0;
  const prepareExportDataset = useCallback(async (sampleRateHz: number, signal: AbortSignal) => {
    signal.throwIfAborted();
    const bridge = window.replaymod;
    const creationTimeSeconds = mediaSource?.creationTimeSeconds;
    if (!rawPointDataset || !mediaSource || creationTimeSeconds === undefined || !bridge) return pointDataset ?? undefined;
    const offsetSeconds = mediaOffsetMs / 1000;
    const start = alignedMediaStart(creationTimeSeconds, offsetSeconds);
    const duration = mediaSource.durationSeconds;
    if (!duration || rawPointDataset.timeBounds[1] < start * 1000 || rawPointDataset.timeBounds[0] > (start + duration) * 1000) {
      return pointDataset ?? undefined;
    }
    const input = rawPointDataset.nativeDatasetId === undefined
      ? {points: await motionInputPoints(rawPointDataset, start, duration)}
      : {datasetId: rawPointDataset.nativeDatasetId};
    signal.throwIfAborted();
    if (input.points?.length === 0) return pointDataset ?? undefined;
    const id = crypto.randomUUID();
    return new Promise<PointDataset>((resolve, reject) => {
      const cleanup = () => {
        unsubscribe();
        signal.removeEventListener("abort", abort);
      };
      const abort = () => {
        cleanup();
        bridge.postMediaGps(id, null);
        reject(signal.reason);
      };
      const unsubscribe = bridge.onMediaGpsResult(update => {
        if (update.id !== id) return;
        unsubscribe();
        if ("error" in update) {
          cleanup();
          reject(new Error(update.error));
          return;
        }
        void withProcessedTrajectory(rawPointDataset, update.result).then(dataset => {
          signal.throwIfAborted();
          resolve(dataset);
        }).catch(error => {
          if ("nativeDatasetId" in update.result) bridge.releaseNativeDataset(update.result.nativeDatasetId);
          reject(error);
        }).finally(cleanup);
      });
      signal.addEventListener("abort", abort, {once: true});
      try {
        bridge.postMediaGps(id, {...input, sourcePath: mediaSource.sourcePath, creationTimeSeconds, offsetSeconds, precision: "export", sampleRateHz});
      } catch (error) { cleanup(); reject(error); }
    });
  }, [mediaOffsetMs, mediaSource, pointDataset, rawPointDataset]);
  const overlayPreviewTime = currentTime === null ? null : currentTime + mediaOffsetMs;
  const hasTrajectoryAtPreviewTime = pointDataset !== null && overlayPreviewTime !== null
    && overlayPreviewTime >= pointDataset.timeBounds[0] && overlayPreviewTime <= pointDataset.timeBounds[1];
  const coverageMetrics = useTimelineMetricClient(pointDataset);
  const coverageKey = useRef(Symbol());
  const [coverage, setCoverage] = useState<{dataset: PointDataset; timestamp: number; covered: boolean} | null>(null);
  useEffect(() => {
    if (!coverageMetrics || !pointDataset?.processedMotion || overlayPreviewTime === null) return;
    let current = true;
    void coverageMetrics.request(coverageKey.current, {
      operation: "coverage", start: 0, end: 0, count: 1, times: Float64Array.of(overlayPreviewTime),
    }).then(values => {
      if (values && current) setCoverage({dataset: pointDataset, timestamp: overlayPreviewTime, covered: values[0] === 1});
    }).catch(error => { if (current) console.error("Trajectory coverage query failed", error); });
    return () => { current = false; };
  }, [coverageMetrics, pointDataset, overlayPreviewTime]);
  const hasGpsGap = coverage?.dataset === pointDataset && coverage?.timestamp === overlayPreviewTime && !coverage.covered;
  const playbackBounds = mediaRange ?? pointDataset?.timeBounds;
  const [playing, setPlaying] = useState(false);
  const playbackRef = useRef<ReplayPlayback | null>(null);
  const togglePlayback = useCallback(() => {
    if (replayScene.clock.current.mode === "playback") playbackRef.current?.pause();
    else playbackRef.current?.play();
  }, [replayScene]);
  useEffect(() => {
    if (astronomyActive) {
      playbackRef.current?.pause();
      replayScene.setCursor(null);
    }
  }, [astronomyActive, replayScene]);
  const setCurrentTime = useCallback((time: number | null) => {
    playbackRef.current?.pause();
    replayScene.setCursor(null);
    replayScene.clock.setTime(time);
  }, [replayScene]);
  useEffect(() => {
    replayScene.clock.setTime(readCached("currentTime", null));
    const unsubscribe = replayScene.clock.subscribe(snapshot => {
      displayCurrentTime(snapshot.time);
      setPlaying(snapshot.mode === "playback");
      writeCached("currentTime", snapshot.time);
    });
    return () => { unsubscribe(); };
  }, [replayScene]);
  useEffect(() => {
    if (!playbackBounds) return;
    const playback = new ReplayPlayback(replayScene.clock, playbackBounds);
    playbackRef.current = playback;
    return () => { playback.destroy(); playbackRef.current = null; };
  }, [playbackBounds, replayScene]);
  useEffect(() => {
    const time = replayScene.clock.current.time;
    if (mediaRange && (time === null || time < mediaRange[0] || time > mediaRange[1])) {
      setCurrentTime(mediaRange[0]);
    }
  }, [mediaRange, replayScene, setCurrentTime]);
  const [exportRange, setExportRange] = useCachedState<TimeBounds | null>("exportRange", null);
  const [trajectoryView, setTrajectoryView] = useCachedState<TimeBounds | null>("timeline-view", null);
  const mapControls = useRef<{centerAtTime: (time: number) => void} | null>(null);

  const [isLoadingData, setIsLoadingData] = useState(false);
  const [dataError, setDataError] = useState("");
  gpsInputRef.current={raw:rawPointDataset,path:mediaSource?.sourcePath??null};
  const [isLoadingMedia, setIsLoadingMedia] = useState(false);
  const [subtitleTrack, setSubtitleTrack] = useCachedState<SubtitleTrack | null>("subtitleTrack", null);
  const [isAudioTextEditorOpen, setIsAudioTextEditorOpen] = useState(false);
  const [isSubtitleEditorOpen, setIsSubtitleEditorOpen] = useCachedState("subtitle-editor-open", false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [subtitleStatus, setSubtitleStatus] = useState("");
  const [maptilerKey, setMaptilerKey] = useState(() => window.replaymod?.settings.maptilerApiKey ?? "");
  const hasMapWorkspace = Boolean(maptilerKey) || window.replaymod?.nativeMainMapRequired === true || Boolean(window.replaymod?.nativeMapTransport);
  const [mapLanguage, setMapLanguage] = useState<MapLanguage>(() => window.replaymod?.settings.mapLanguage ?? "auto");
  const [buildingCacheLimitMB,setBuildingCacheLimitMB]=useState(()=>window.replaymod?.settings.buildingCacheLimitMB??256);
  const [cacheLimitMB, setCacheLimitMB] = useState(() => window.replaymod?.settings.cacheLimitMB ?? DEFAULT_CACHE_LIMIT_MB);
  const [cacheUsage, setCacheUsage] = useState<{ bytes: number; entries: number } | null>(null);
  const [buildingCacheStats,setBuildingCacheStats]=useState({bytes:0,features:0});
  const [pointerLocation, setPointerLocation] = useState<TerrainProfilePoint | null>(null);

  const saveAppSettings = (settings: AppSettings) => {
    const error = window.replaymod?.saveSettings(settings);
    if (error) { setDataError(error); setSettingsStatus(error); return false; }
    return true;
  };

  const saveMaptilerKey = (key: string) => {
    if (!saveAppSettings({ maptilerApiKey: key, mapLanguage, buildingCacheLimitMB, cacheLimitMB })) return false;
    setMaptilerKey(key.trim());
    return true;
  };

  const saveMapLanguage = (language: MapLanguage) => {
    if (!saveAppSettings({ maptilerApiKey: maptilerKey, mapLanguage: language, buildingCacheLimitMB, cacheLimitMB })) return;
    setMapLanguage(language);
    setSettingsStatus("地图文字语言已更新");
  };

  const clearMaptilerKey = () => saveMaptilerKey("");

  const saveBuildingCacheLimit=(limit:number)=>{
    if(!saveAppSettings({maptilerApiKey:maptilerKey,mapLanguage,buildingCacheLimitMB:limit,cacheLimitMB}))return;
    setBuildingCacheLimitMB(limit);setSettingsStatus(`建筑 LOD 内存上限已设为 ${limit} MB`);
  };

  const saveCacheLimit = (limit: number) => {
    if (!saveAppSettings({maptilerApiKey: maptilerKey, mapLanguage, buildingCacheLimitMB, cacheLimitMB: limit})) return;
    setCacheLimitMB(limit);
    setSettingsStatus("磁盘缓存上限已更新");
  };

  useEffect(() => {
    const bridge = window.replaymod;
    if (activeTab !== "settings" || !bridge?.getCacheUsage) return;
    let active = true;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const usage = await bridge.getCacheUsage();
        if (active) setCacheUsage(usage);
      } catch {
        if (active) setCacheUsage(null);
      } finally {
        pending = false;
      }
    };
    void refresh();
    const timer = window.setInterval(refresh, 2000);
    return () => { active = false; window.clearInterval(timer); };
  }, [activeTab, cacheLimitMB]);

  useEffect(()=>{
    const update=(event:Event)=>setBuildingCacheStats((event as CustomEvent<{bytes:number;features:number}>).detail);
    window.addEventListener("building-cache-stats",update);
    return()=>window.removeEventListener("building-cache-stats",update);
  },[]);

  const canSetExportRange = overlayPreviewTime !== null && exportRange !== null;
  const setExportBoundary = useCallback((boundary: "in" | "out") => {
    if (overlayPreviewTime === null || !exportRange) return;
    const [start, end] = exportRange;
    setExportRange(boundary === "in"
      ? [Math.min(overlayPreviewTime, end), end]
      : [start, Math.max(overlayPreviewTime, start)]);
  }, [overlayPreviewTime, exportRange, setExportRange]);

  useEffect(() => {
    const handleRangeShortcut = (event: KeyboardEvent) => {
      if (
        !canSetExportRange ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        isEditableTarget(event.target)
      ) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key !== "i" && key !== "o") return;
      event.preventDefault();
      setExportBoundary(key === "i" ? "in" : "out");
    };

    window.addEventListener("keydown", handleRangeShortcut);
    return () => window.removeEventListener("keydown", handleRangeShortcut);
  }, [canSetExportRange, setExportBoundary]);

  const selectMapPoint = useCallback((timestamp: number, center: boolean) => {
    setAnnotationSelectedId(null);
    setCurrentTime(timestamp);
    if (center && pointDataset) {
      setTrajectoryView(view => centerTimelineRange(view ?? pointDataset.timeBounds, timestamp));
    }
  }, [pointDataset, setCurrentTime, setTrajectoryView]);

  useEffect(() => {
    let isActive = true;

    if (!window.replaymod) {
      return;
    }

    setIsLoadingData(true);
    window.replaymod
      .loadDefaultLocationCsv()
      .then((dataset) => {
        if (!isActive || !dataset) {
          return;
        }

        setPointDataset(dataset);
        setCurrentTime(readCached("currentTime", dataset.timeBounds[0]));
        setExportRange(readCached("exportRange", dataset.timeBounds));
      })
      .catch((error: unknown) => {
        if (isActive) {
          setDataError(
            error instanceof Error
              ? error.message
              : "恢复上次打开的 CSV 时发生未知错误。",
          );
        }
      })
      .finally(() => {
        if (isActive) {
          setIsLoadingData(false);
        }
      });

    return () => {
      isActive = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    window.replaymod?.loadCachedMedia().then(source => {
      if (active) setMediaSource(current => current ?? source);
    }).catch(error => { if (active) setDataError(String(error)); });
    return () => { active = false; };
  }, []);

  const openLocationCsv = async () => {
    if (!window.replaymod || isLoadingData) {
      return;
    }

    setIsLoadingData(true);
    setDataError("");

    try {
      const dataset = await window.replaymod.openLocationCsv();

      if (dataset) {
        setPointDataset(dataset);
        if (!mediaRange) setCurrentTime(dataset.timeBounds[0]);
        setTrajectoryView(dataset.timeBounds);
        setExportRange(dataset.timeBounds);
      }
    } catch (error) {
      setDataError(
        error instanceof Error ? error.message : "载入 CSV 数据时发生未知错误。",
      );
    } finally {
      setIsLoadingData(false);
    }
  };

  const openMedia = async () => {
    if (!window.replaymod || isLoadingMedia) return;
    setIsLoadingMedia(true);
    setDataError("");

    try {
      const source = await window.replaymod.openMedia();
      if (source) {
        setMediaSource(source);
        setMediaOpenVersion(version => version + 1);
        setAlignmentPreviewOffset(0);
        setShowVideo(true);
        setActiveTab("sources");
        const bounds = videoTimeBounds(source);
        if (bounds) {
          setBottomPanelCollapsed(false);
          setCurrentTime(bounds[0]);
        }
        setSubtitleTrack(null);
        setSubtitleStatus("");
      }
    } catch (error) {
      setDataError(error instanceof Error ? error.message : "载入视频时发生未知错误。");
    } finally {
      setIsLoadingMedia(false);
    }
  };

  const generateSubtitles = async () => {
    if (!window.replaymod || !mediaSource || isTranscribing) return;
    setIsTranscribing(true);
    setSubtitleStatus("正在提取音频并识别人声…");
    try {
      const track = await window.replaymod.transcribeMedia(mediaSource.sourcePath);
      setSubtitleTrack(track);
      setSubtitleStatus(`已生成 ${track.cues.length} 条字幕，可直接修改。`);
    } catch (error) {
      setSubtitleStatus(error instanceof Error ? error.message : "生成字幕失败。");
    } finally {
      setIsTranscribing(false);
    }
  };

  const saveSubtitles = async () => {
    if (!window.replaymod || !mediaSource || !subtitleTrack) return;
    setSubtitleStatus("正在保存字幕轨…");
    try {
      const saved = await window.replaymod.saveSubtitles(
        mediaSource.sourcePath,
        subtitleTrack,
      );
      setSubtitleStatus(`已保存：${saved.srtPath}`);
    } catch (error) {
      setSubtitleStatus(error instanceof Error ? error.message : "保存字幕失败。");
    }
  };

  const hasDesktopMenu = window.replaymod?.platform === "darwin" || window.replaymod?.platform === "win32";
  useEffect(() => {
    if (!hasDesktopMenu || !window.replaymod) return;
    const bridge = window.replaymod;
    const update = () => bridge.updateMenuState({
      openLocation: !isLoadingData,
      openMedia: !isLoadingMedia,
      subtitles: mediaSource !== null,
      range: canSetExportRange,
    });
    update();
    window.addEventListener("focus", update);
    const unsubscribe = bridge.onMenuAction(action => {
      switch (action) {
        case "open-location": void openLocationCsv(); break;
        case "open-media": void openMedia(); break;
        case "open-subtitles": if (mediaSource) setIsSubtitleEditorOpen(true); break;
        case "set-in": setExportBoundary("in"); break;
        case "set-out": setExportBoundary("out"); break;
      }
    });
    return () => { unsubscribe(); window.removeEventListener("focus", update); };
  }, [hasDesktopMenu, isLoadingData, isLoadingMedia, mediaSource, mediaRange, canSetExportRange, setExportBoundary, setActiveTab, setBottomPanelCollapsed, setCurrentTime]);

  return (
    <main className={`app-shell ${mediaActive ? "media-workspace" : ""}`}>
      {!mediaActive && <div className="map-background">
        {hasMapWorkspace ? (
          <MapViewport
            scene={replayScene}
            legendContainer={mapLegendContainer}
            apiKey={maptilerKey}
            mapLanguage={mapLanguage}
            buildingCacheLimitMB={buildingCacheLimitMB}
            onClearKey={clearMaptilerKey}
            controls={mapControls}
            onPointSelect={selectMapPoint}
            onPointerLocation={setPointerLocation}
            pointDataset={pointDataset}
            viewportDataset={rawPointDataset}
            flightRoutes={flightRoutes}
            flightRouteSegments={flightRouteSegments}
            flightAirports={flightAirports}
            onMapViewStateChange={syncReplayMapView}
            onMoveAnnotationCoordinate={(id,index,coordinate)=>setAnnotations(p=>({...p,nodes:p.nodes.map(n=>n.id===id?{...n,coordinates:n.coordinates.map((c,i)=>i===index?coordinate:c)}:n)}))}
            annotations={annotations}
            annotationSelectedId={annotationSelectedId}
            annotationFocus={annotationFocus}
            onAnnotationElevationProfile={setAnnotationElevationProfile}
            onAnnotationSelect={selectAnnotation}
            onAnnotationFocus={focusAnnotation}
            astronomy={astronomyMap}
            onObservationSelect={setObservationPoint}
            drawMode={drawMode}
            onDrawCoordinate={coordinate=>drawMode==="point"?addAnnotation([coordinate],"point"):setDraftCoordinates(p=>[...p,coordinate])}
            onFinishRoute={finishRoute}
            onCancelDrawing={()=>{setDrawMode("select");setDraftCoordinates([]);}}
          />
        ) : (
          <MapTokenSetup onSave={saveMaptilerKey} />
        )}
      </div>}
      <ReplayRenderSurface scene={replayScene}/>

      <header className="titlebar">
        <div className="brand">
          <span className="brand-mark">R</span>
          <span className="brand-copy">
            <strong>现实回放</strong>
            <small>REPLAY MOD REALITY</small>
          </span>
        </div>
        <button className="project-state trajectory-file-button" type="button"
          title={pointDataset ? `选择轨迹文件 · 当前：${pointDataset.sourceName}` : "选择轨迹 CSV 文件"}
          aria-label="选择轨迹文件" aria-busy={isLoadingData}
          disabled={isLoadingData} onClick={() => void openLocationCsv()}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 7V4h7l2 3h9v13H3Z M3 10h18"/></svg>
          <span>{isLoadingData ? "正在读取轨迹…" : pointDataset?.sourceName ?? "选择轨迹文件…"}</span>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 10 5 5 5-5"/></svg>
        </button>
        {!mediaActive && hasMapWorkspace && <nav className="titlebar-map-tools" aria-label="地图工具">
          <div className="render-layer-toggles" aria-label="图层开关">
            {(Object.keys(renderLayerLabels) as RenderLayerId[]).map(id => <button
              key={id} type="button" aria-pressed={resolvedLayerVisibility[id]}
              title={renderLayerLabels[id]}
              onClick={() => setLayerVisible(id, !resolvedLayerVisibility[id])}
            >{renderLayerLabels[id]}</button>)}
          </div>
          {!astronomyActive && ([
            {mode: "select", label: "选择", path: "M5 3l14 9-7 1-3 7Z"},
            {mode: "point", label: "标点", path: "M12 21s7-6 7-12a7 7 0 1 0-14 0c0 6 7 12 7 12Z M15 9a3 3 0 1 1-6 0 3 3 0 0 1 6 0"},
            {mode: "route", label: "画路线", path: "M6 6h9a4 4 0 0 1 0 8H9a4 4 0 0 0 0 8 M6 3v6 M3 6h6 M18 19v4 M16 21h4"},
          ] as const).map(tool => <button key={tool.mode} className={`tool-button ${drawMode === tool.mode ? "active" : ""}`}
            type="button" title={tool.label} aria-label={tool.label} aria-pressed={drawMode === tool.mode}
            disabled={tool.mode !== "select" && !annotationsReady}
            onClick={() => {
              if (tool.mode !== "select" && !resolvedLayerVisibility.annotations) {
                setLayerVisible("annotations", true);
              }
              setDrawMode(tool.mode);
              setDraftCoordinates([]);
            }}>
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={tool.path}/></svg>
          </button>)}
          {!astronomyActive && drawMode === "route" && <>
            <button className="tool-button" type="button" title={`完成路线（${draftCoordinates.length} 个点）`} aria-label="完成路线" disabled={draftCoordinates.length < 2} onClick={finishRoute}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg>
            </button>
            <button className="tool-button" type="button" title="撤回一点" aria-label="撤回一点" disabled={!draftCoordinates.length} onClick={() => setDraftCoordinates(p => p.slice(0, -1))}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 5 4 10l5 5 M4 10h10a6 6 0 0 1 0 12"/></svg>
            </button>
          </>}
        </nav>}
        <div className="titlebar-legend-slot" ref={setMapLegendContainer} />
      </header>

      <section className={`workspace ${leftPanelCollapsed ? "left-panel-collapsed" : ""} ${bottomPanelCollapsed ? "bottom-panel-collapsed" : ""} ${astronomyActive ? "astronomy-workspace" : ""}`}>
        <aside className="activity-bar" aria-label="工作区模块">
          {tabs.map(tab => <button key={tab.id} type="button"
            className={`activity-button ${!leftPanelCollapsed && activeTab === tab.id ? "active" : ""} ${tab.id === "settings" ? "settings-entry" : ""}`}
            title={tab.label} aria-label={tab.label} aria-pressed={!leftPanelCollapsed && activeTab === tab.id}
            onClick={() => {
              if (!leftPanelCollapsed && activeTab === tab.id) {
                setLeftPanelCollapsed(true);
                return;
              }
              if (tab.id === "astronomy") {
                setBottomPanelCollapsed(false);
              }
              setActiveTab(tab.id);
              setLeftPanelCollapsed(false);
            }}>
            <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={tab.path}/></svg>
          </button>)}
        </aside>

        <aside className="library-panel">
          <PanelHeader title={tabs.find(tab => tab.id === activeTab)?.label ?? "地图标注"} action="收起左侧面板" onAction={() => setLeftPanelCollapsed(true)} />
          <div className="workspace-page" hidden={activeTab !== "annotations"}>
          <AnnotationPanel project={annotations} onChange={setAnnotations} selectedId={annotationSelectedId} onSelect={selectAnnotation} onFocus={focusAnnotation} status={annotationStatus} ready={annotationsReady}/>
          </div>
          <div className="workspace-page media-page" hidden={!mediaActive}>
          <section className="library-section">
            <h2 className="section-label">
              时间压缩
            </h2>
            <div className="time-compression-list">
              <button type="button" onClick={() => setIsAudioTextEditorOpen(true)}>文字剪辑音频</button>
              <button
                type="button"
                disabled={!mediaSource}
                onClick={() => setIsSubtitleEditorOpen(true)}
              >谈话类 · 字幕轨</button>
            </div>
          </section>
          <section className="library-section">
            <h2 className="section-label">
              视频源
            </h2>
            <div className={mediaSource ? "data-source-item" : "empty-list"}>
              {mediaSource ? (
                <>
                  <strong>{mediaSource.sourceName}</strong>
                  <span>
                    {mediaSource.isLikelyDji ? "DJI · " : ""}
                    {mediaSource.tracks.length} 轨 · {mediaSource.capabilities.encoders.filter((encoder) => encoder.hardwareAccelerated).length} 个硬件编码器
                  </span>
                </>
              ) : "尚未载入视频"}
            </div>
            <button className="primary-action" type="button" title="载入原片，并读取拍摄时间和可用的姿态数据" disabled={isLoadingMedia} onClick={() => void openMedia()}>
              {isLoadingMedia ? "正在检查视频..." : "载入视频"}
            </button>
            {mediaSource && <button type="button" className="primary-action" title="切换预览背景，继续显示仪表和小地图" onClick={() => setShowVideo(value => !value)}>
              {showVideo ? "使用黑底预览" : "显示视频预览"}
            </button>}
          </section>
          {mediaSource&&<MediaAlignmentPanel key={`${mediaSource.sourcePath}:${mediaOpenVersion}`} source={mediaSource} dataset={rawPointDataset} active={mediaActive}
              onPreviewOffsetChange={setAlignmentPreviewOffset}
              onProcessed={result=>{
                if (!result) { setMotionGps(null); return; }
                if(rawPointDataset&&gpsInputRef.current.raw===rawPointDataset&&gpsInputRef.current.path===mediaSource.sourcePath) {
                  startTransition(()=>setMotionGps({raw:rawPointDataset,path:mediaSource.sourcePath,result}));
                } else if ("nativeDatasetId" in result) window.replaymod?.releaseNativeDataset(result.nativeDatasetId);
              }}
              onAligned={next=>{
                const nextRange = videoTimeBounds(next);
                const time = replayScene.clock.current.time;
                if (mediaRange && nextRange && time !== null && time >= mediaRange[0] && time <= mediaRange[1]) {
                  setCurrentTime(nextRange[0] + (time - mediaRange[0]));
                }
                setAlignmentPreviewOffset(0);
                setMediaSource(current=>current?.sourcePath===next.sourcePath?next:current);
              }} />}
          {dataError && <div className="data-error">{dataError}</div>}
          <section className="library-section">
          <h2 className="section-label">视频导出</h2>
          <div className="range-editor">
            <p>移动红色播放头，再设置导出区间。</p>
            <div>
              <button type="button" title="将当前播放头位置设为导出起点（I）" disabled={!canSetExportRange} onClick={() => setExportBoundary("in")}>设为入点 (I)</button>
              <button type="button" title="将当前播放头位置设为导出终点（O）" disabled={!canSetExportRange} onClick={() => setExportBoundary("out")}>设为出点 (O)</button>
            </div>
            {exportRange && <code>{new Date(exportRange[0]).toLocaleString("zh-CN")}<br />— {new Date(exportRange[1]).toLocaleString("zh-CN")}</code>}
          </div>
          <ExportWorkspace current={pointDataset && exportRange ? {
            dataset: pointDataset, movementDataset: rawPointDataset ?? pointDataset, range: exportRange,
            apiKey: maptilerKey, mapLanguage, scene: replayScene, source: mediaSource, mediaOffsetMs,
            active: mediaActive, previewContainer: previewHost, previewTime: overlayPreviewTime, prepareExportDataset,
          } : null}/>
          </section>

          </div>
          <div className="workspace-page" hidden={activeTab !== "flights"}>
            <FlightPanel
              dataset={pointDataset}
              apiKey={maptilerKey}
              active={activeTab === "flights"}
              mapLanguage={mapLanguage}
              systemLanguageIsZh={(navigator.languages?.[0] ?? navigator.language).toLowerCase().startsWith("zh")}
              onFlightRoutesChange={setFlightRoutes}
              onFlightRouteSegmentsChange={setFlightRouteSegments}
              onFlightAirportsChange={setFlightAirports}
            />
          </div>
          {astronomyMap && <AstronomyPanel state={astronomyMap} date={observationClock.date}
            offset={observationOffset} onTimeChange={setObservationMinute}/>}
          <div className="workspace-page settings-page" hidden={activeTab !== "settings"}>
            <div className="settings-heading"><small>REPLAY MOD REALITY</small><h2>设置</h2><p>工作区偏好自动保存在本机。</p></div>
            <HDRSettings/>
            <h3>本地语音识别</h3><LocalSpeechModels/>
            <h3>地图服务</h3>
            <form onSubmit={event => {event.preventDefault(); if (saveMaptilerKey(keyDraft)) {setKeyDraft(""); setSettingsStatus("地图密钥已更新");}}}>
              <label htmlFor="settings-map-key">MapTiler API Key</label>
              <p>{maptilerKey ? "已连接 · 输入新密钥可替换" : "尚未连接地图服务"}</p>
              <input id="settings-map-key" type="password" autoComplete="off" placeholder="输入新的 API Key" value={keyDraft} onChange={event => setKeyDraft(event.target.value)}/>
              <button className="primary-action" disabled={!keyDraft.trim()} type="submit">保存并连接</button>
              <button type="button" disabled={!maptilerKey} onClick={() => {if (saveMaptilerKey("")) setSettingsStatus("地图密钥已移除");}}>移除密钥</button>
            </form>
            <label className="settings-row" htmlFor="settings-map-language">
              <span>地图文字语言</span>
              <select id="settings-map-language" value={mapLanguage} onChange={event => saveMapLanguage(event.target.value as MapLanguage)}>
                <option value="auto">跟随系统</option>
                <option value="local">当地语言</option>
                <option value="zh">中文</option>
                <option value="en">English</option>
              </select>
            </label>
            <p>切换后底图地名会立即更新；缺少翻译时使用当地名称。</p>
            <h3>磁盘缓存</h3>
            <label className="settings-row" htmlFor="settings-cache-limit">
              <span>可淘汰资源容量</span>
              <select id="settings-cache-limit" value={cacheLimitMB} onChange={event => saveCacheLimit(Number(event.target.value))}>
                {[...new Set([256, 512, 1024, 2048, 4096, 8192, 16384, 32768, cacheLimitMB])].sort((a, b) => a - b).map(value =>
                  <option key={value} value={value}>{value % 1024 === 0 ? `${value / 1024} GB` : `${value} MB`}</option>)}
              </select>
            </label>
            <div className="settings-row"><span>磁盘已用</span><strong>{cacheUsage ? `${(cacheUsage.bytes / 1024 / 1024).toFixed(1)} MB` : "—"}</strong></div>
            <p>普通地图资源和项目缓存分别使用此上限。超过上限时优先淘汰最久未使用的条目。全球 0–7 级瓦片受保护。</p>
            <h3>建筑 LOD 内存</h3>
            <label className="settings-row" htmlFor="settings-building-cache-limit">
              <span>内存上限</span>
              <select id="settings-building-cache-limit" value={buildingCacheLimitMB} onChange={event=>saveBuildingCacheLimit(Number(event.target.value))}>
                {[64,128,256,512,1024,2048].map(value=><option key={value} value={value}>{value>=1024?`${value/1024} GB`:`${value} MB`}</option>)}
              </select>
            </label>
            <div className="settings-row"><span>当前已用</span><strong>{buildingCacheStats.bytes<1024*1024?`${(buildingCacheStats.bytes/1024).toFixed(1)} KB`:`${(buildingCacheStats.bytes/1024/1024).toFixed(1)} MB`}</strong></div>
            <p>{buildingCacheStats.features.toLocaleString("zh-CN")} 个建筑要素；此上限控制当前窗口保留的建筑要素。</p>
            <h3>本地存储</h3>
            <p>标注、视角和导出偏好会自动保存。</p>
            <button type="button" disabled={!window.replaymod} onClick={() => {
              if (cacheError()) setSettingsStatus(cacheError());
              void window.replaymod?.openCacheDirectory().then(error => setSettingsStatus(error || "已打开缓存目录"));
            }}>打开缓存目录 ↗</button>
            <h3>操作快捷键</h3>
            <div className="settings-row"><span>设置导出入点</span><kbd>I</kbd></div>
            <div className="settings-row"><span>设置导出出点</span><kbd>O</kbd></div>
            <p role="status">{settingsStatus}</p>
          </div>
        </aside>

        <section className="stage-column">


          {mediaActive ? <VideoPreview source={showVideo ? mediaSource : null} range={mediaRange} time={currentTime} playing={playing}
            playbackShortcut={!isSubtitleEditorOpen && Boolean(playbackBounds || mediaSource)}
            onTogglePlayback={togglePlayback}
            showOverlay={mediaRange ? hasTrajectoryAtPreviewTime && !hasGpsGap : !showVideo || mediaSource === null} onOverlayHost={setPreviewHost}/> : <div className="map-interaction-area" aria-label="地图视图" />}

          <div className="bottom-panel">
            <button className="bottom-panel-toggle" type="button"
              title={bottomPanelCollapsed ? "展开底部面板" : "收起底部面板"}
              aria-label={bottomPanelCollapsed ? "展开底部面板" : "收起底部面板"}
              aria-expanded={!bottomPanelCollapsed} onClick={() => setBottomPanelCollapsed(value => !value)}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={bottomPanelCollapsed ? "m5 15 7-7 7 7" : "m5 9 7 7 7-7"}/></svg>
            </button>
            <div className="bottom-panel-content">
              {astronomyActive ? <AstronomyTimeline day={skyDay} date={observationClock.date} minute={observationClock.minute}
                offset={observationOffset} onOffsetChange={setObservationOffset}
                onDateChange={date => setObservationClock(clock => ({ ...clock, date }))}
                onTimeChange={setObservationMinute} onNow={() => setObservationClock(observationNow(observationOffset))}
              /> : selectedRoute && !mediaActive ? <ElevationProfile scene={replayScene} coordinates={annotationElevationProfile} routeName={selectedRoute.name} onHover={syncElevationHover}/> : <Timeline
                scene={replayScene}
                dataset={pointDataset}
                trajectoryView={trajectoryView}
                setTrajectoryView={setTrajectoryView}
                mediaRange={mediaRange}
                mediaViewKey={mediaSource?.sourcePath}
                trajectoryBounds={rawPointDataset?.timeBounds}
                mediaOffsetMs={mediaOffsetMs}
                currentTime={overlayPreviewTime}
                onCurrentTimeChange={timestamp => setCurrentTime(timestamp - mediaOffsetMs)}
                playing={playing}
                onTogglePlayback={togglePlayback}
                onStepFrame={direction => playbackRef.current?.step(direction)}
                onHoverTimeChange={syncReplayTimelineHover}
                onCenterMap={time => mapControls.current?.centerAtTime(time)}
                selectionRange={exportRange}
                metrics={timelineMetrics}
              />}
            </div>
          </div>
        </section>


      </section>

      <AudioTextEditor open={isAudioTextEditorOpen} onClose={() => setIsAudioTextEditorOpen(false)} />
      {isSubtitleEditorOpen && (
        <SubtitleEditor
          track={subtitleTrack}
          busy={isTranscribing}
          status={subtitleStatus}
          onChange={setSubtitleTrack}
          onClose={() => setIsSubtitleEditorOpen(false)}
          onGenerate={() => void generateSubtitles()}
          onSave={() => void saveSubtitles()}
        />
      )}

      <footer className="statusbar">
        <span className="ready-state">
          {dataError
            ? "数据载入失败"
            : isLoadingData
              ? "正在解析数据"
              : "系统就绪"}
        </span>
        <span className="status-spacer" />
        <span className="pointer-location">
          {pointerLocation
            ? `经度 ${pointerLocation[0].toFixed(5)}  纬度 ${pointerLocation[1].toFixed(5)}  海拔 ${Number.isFinite(pointerLocation[2]) ? `${Math.round(pointerLocation[2])} m` : "…"}`
            : "经度 —  纬度 —  海拔 —"}
        </span>
        <span>
          数据点 {pointDataset?.pointCount.toLocaleString("zh-CN") ?? "0"}
        </span>

        <span>{window.replaymod?.platform ?? "web-preview"}</span>
      </footer>
    </main>
  );
}
