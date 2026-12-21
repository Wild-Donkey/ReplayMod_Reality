import type { DerivedTrajectoryColumns, TrajectoryColumnQuery } from "../shared/trajectoryColumns";
import type { TimelineMetricDataset, TimelineMetricQuery } from "../shared/timelineMetrics";
import {GPS_PROGRESS_CHANNEL,GPS_RESULT_CHANNEL,POST_GPS_CHANNEL,type MotionGpsProgress,type MotionGpsRequest,type MotionGpsUpdate} from "../shared/mediaAlignment";
import {unpackMotionGpsResult,type MotionGpsWireUpdate} from "../shared/motionGpsWire";
import type {LocalSpeechStatus,LocalSpeechUpdate} from "../shared/localSpeech";
import type { AudioDocument, AudioBlock } from "../../../../packages/media/src/audio-document";
import type { CompositeExportRequest, OfflineExportOptions, OfflineExportSession, OfflineExportSegment } from "../shared/overlayExport";
import type {GpuExportResult, GpuOverlayRequest, GpuOverlayStart, NativeGpuOverlayRequest, NativeTrailInput, PreviewHudFrame} from "../shared/gpuOverlay";
import type { DisplayHDRInfo } from "../shared/display";
import { contextBridge, ipcRenderer, sharedTexture } from "electron";
import type {InteractiveFrame, InteractiveMapCamera, InteractiveMapTransport, MacPixelFrame, WindowsSharedFrame} from "../shared/interactiveFrame";
import type {FeatureCollection, Geometry} from "geojson";
import type {InteractiveMapOverlay, NativeBasemapVisibility} from "../shared/nativeMapStyle";
import {requestGPUDevice, type GPU} from "../renderer/shared/gpu";

const mapSurfaces = new WeakMap<HTMLCanvasElement, Promise<{
  device: GPU; context: GPU; width: number; height: number; format?: string;
}>>();

function acceptsNativeMapFrame(canvas: HTMLCanvasElement, {camera, inputCamera}: InteractiveFrame) {
  const target = canvas.dataset.nativeCameraTarget;
  if (!camera || !target) return true;
  if (canvas.dataset.nativeCameraMoving === "true") return canvas.dataset.nativeFrame !== "ready";
  if (inputCamera) return inputCamera.join(" ") === target;
  const [lng, lat, zoom, bearing, pitch] = target.split(" ").map(Number);
  const wrap = (delta: number) => ((delta + 180) % 360 + 360) % 360 - 180;
  const halfPixel = 180 / (512 * 2 ** zoom);
  return Math.abs(wrap(camera[0] - lng)) <= halfPixel
    && Math.abs(camera[1] - lat) <= halfPixel * Math.cos(lat * Math.PI / 180)
    && Math.abs(camera[2] - zoom) < .0001
    && Math.abs(wrap(camera[3] - bearing)) < .0001
    && Math.abs(camera[4] - pitch) < .0001;
}

async function presentNativeTexture(canvas: HTMLCanvasElement, frame: VideoFrame, hdr: boolean, isCurrent: () => boolean) {
  let pending = mapSurfaces.get(canvas);
  if (!pending) {
    pending = requestGPUDevice().then(device => {
      const context = (canvas as GPU).getContext("webgpu");
      if (!context) throw new Error("Native map canvas has no WebGPU context");
      void device.lost.then(() => mapSurfaces.delete(canvas));
      return {device, context, width: 0, height: 0};
    }).catch(error => { mapSurfaces.delete(canvas); throw error; });
    mapSurfaces.set(canvas, pending);
  }
  const surface = await pending;
  if (!isCurrent()) return;
  const {device, context} = surface;
  const width = frame.displayWidth, height = frame.displayHeight;
  const format = hdr ? "rgba16float" : "rgba8unorm";
  const probe = hdr && canvas.hasAttribute("data-probe-hdr");
  if (surface.width !== width || surface.height !== height || surface.format !== format) {
    canvas.width = surface.width = width;
    canvas.height = surface.height = height;
    context.configure({device, format, alphaMode: "premultiplied",
      toneMapping: {mode: hdr ? "extended" : "standard"}, usage: probe ? 0x13 : 0x12}); // COPY_DST | RENDER_ATTACHMENT; probe also reads back.
    surface.format = format;
  }
  const texture = context.getCurrentTexture();
  device.queue.copyExternalImageToTexture({source: frame}, {texture, premultipliedAlpha: true}, [width, height]);
  if (probe) {
    const buffer = device.createBuffer({size: 256, usage: 0x09}); // MAP_READ | COPY_DST
    try {
      const commands = device.createCommandEncoder();
      commands.copyTextureToBuffer({texture, origin: [width >> 1, height >> 1]}, {buffer, bytesPerRow: 256}, [1, 1]);
      device.queue.submit([commands.finish()]);
      await buffer.mapAsync(1);
      canvas.dataset.hdrProbePixel = Array.from(new Uint16Array(buffer.getMappedRange(), 0, 4)).join(",");
    } finally {
      buffer.destroy();
    }
  } else {
    await device.queue.onSubmittedWorkDone();
  }
}

ipcRenderer.on("native-map:failed", (_event, id: string) => document.getElementById(id)?.dispatchEvent(new Event("native-map-failed")));
ipcRenderer.on("native-map:textures", (event, canvasId: string) => {
    const port = event.ports[0];
    if (!port) return;
    let latestFrame = 0;
  port.onmessage = async ({data}: MessageEvent<WindowsSharedFrame | MacPixelFrame>) => {
      let imported: Electron.SharedTextureImportedSubtle | undefined;
      let failure: string | undefined;
      let copyFinished = false;
      const release = () => port.postMessage({frame: data.frame, error: failure});
      try {
        const canvas = document.getElementById(canvasId);
        if (!(canvas instanceof HTMLCanvasElement)) return;
        if (!acceptsNativeMapFrame(canvas, data)) return;
        latestFrame = data.frame;
        const publish = () => {
          if (data.camera) canvas.dataset.frameCamera = data.camera.join(" ");
          if (data.terrain) canvas.dataset.terrainPaint = JSON.stringify(data.terrain);
          else delete canvas.dataset.terrainPaint;
          canvas.dispatchEvent(new Event("native-map-frame"));
        };
        if ("pixels" in data) {
          if (canvas.width !== data.width) canvas.width = data.width;
          if (canvas.height !== data.height) canvas.height = data.height;
          const context = canvas.getContext("2d");
          if (!context) throw new Error("Could not open the native map canvas");
          context.putImageData(new ImageData(data.pixels, data.width, data.height), 0, 0);
          publish();
          return;
        }
        const sibling = canvas.nextElementSibling;
        const hdrOutput = sibling instanceof HTMLCanvasElement && sibling.hasAttribute("data-native-hdr-output") ? sibling : null;
        const ntHandle = Buffer.alloc(8);
        ntHandle.writeBigUInt64LE(BigInt(data.handle));
        imported = sharedTexture.subtle.importSharedTexture({
          codedSize: {width: data.width, height: data.height}, pixelFormat: data.pixelFormat, handle: {ntHandle},
          ...(data.pixelFormat === "rgbaf16" ? {colorSpace: {
            primaries: "bt709", transfer: "linear", matrix: "rgb", range: "full",
          } as const} : {}),
        });
        const frame = imported.getVideoFrame();
        try {
          const hdr = data.pixelFormat === "rgbaf16";
          if (hdr || hdrOutput?.hasAttribute("data-native-map-presentation")) {
            const isCurrent = () => document.getElementById(canvasId) === canvas && latestFrame === data.frame
              && acceptsNativeMapFrame(canvas, data);
            // Copy into a canvas-owned GPU texture. Canvas2D can retain the imported
            // video frame in its drawing list after VideoFrame.close().
            await presentNativeTexture(hdrOutput ?? canvas, frame, hdr, isCurrent);
            copyFinished = true;
            if (!isCurrent()) return;
            if (hdrOutput) {
              hdrOutput.hidden = false;
              canvas.style.opacity = "0";
            }
          }
          else {
            const context = canvas.getContext("2d");
            if (!context) return;
            if (canvas.hasAttribute("data-native-hud")) {
              const x = canvas.width / 1920, y = canvas.height / 1080;
              context.clearRect(0, 0, canvas.width, canvas.height);
              context.drawImage(frame, (data.left ?? 0) * x, (data.top ?? 0) * y, frame.displayWidth * x, frame.displayHeight * y);
            } else {
              if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
              if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
              context.clearRect(0, 0, canvas.width, canvas.height);
              context.drawImage(frame, 0, 0);
            }
            if (hdrOutput) {
              hdrOutput.hidden = true;
              canvas.style.opacity = "";
            }
          }
        }
        finally { frame.close(); }
        publish();
      } catch (error) {
        failure = String(error);
      } finally {
        if (copyFinished) {
          // The canvas owns its copy and the queue has finished reading the input.
          // Electron can dispose of its import independently of the producer's lease.
          imported?.release();
          release();
        } else if (imported) imported.release(release);
        else release();
      }
    };
});
import { ALIGN_MEDIA_CHANNEL, type MediaAlignmentRequest, type MediaAlignmentResult } from "../shared/mediaAlignment";
import type { AppSettings } from "../shared/settings";
import type { ConfirmedFlightRecord, FlightGroundResume, FlightScreeningCache } from "../shared/confirmedFlight";
import { MAP_SCROLL_GESTURE_CHANNEL, MAP_SCROLL_TARGET_CHANNEL, SCROLL_SOURCE_CHANNEL, type MapScrollGesture, type ScrollSource } from "../shared/scrollInput";
import { MENU_ACTION_CHANNEL, MENU_STATE_CHANNEL, type MenuAction, type MenuState } from "../shared/menu";
import type { PointDataset } from "../../../../packages/data/src";
import { CLOSE_FOOTPRINT_LOD_CHANNEL, FOOTPRINT_LOD_CHANNEL, type FootprintLodResult, type FootprintLodSamples, type FootprintLodView } from "../shared/footprintLod";
import type {
  MediaSource,
  SavedSubtitleTrack,
  SubtitleTrack,
} from "../../../../packages/media/src";

const OPEN_LOCATION_CSV_CHANNEL = "data:open-location-csv";
const LOAD_DEFAULT_LOCATION_CSV_CHANNEL = "data:load-default-location-csv";
const OPEN_MEDIA_CHANNEL = "media:open";
const TRANSCRIBE_MEDIA_CHANNEL = "media:transcribe";
const SAVE_SUBTITLES_CHANNEL = "media:save-subtitles";

export interface DesktopBridge {
  getLocalSpeechStatus(): Promise<LocalSpeechStatus>;
  downloadSpeechModel(id:string): Promise<LocalSpeechStatus>;
  selectSpeechModel(role:"asr"|"aligner",id:string): Promise<LocalSpeechStatus>;
  addSpeechModelFolder(): Promise<LocalSpeechStatus|null>;
  openSpeechModelDirectory(): Promise<void>;
  onLocalSpeechProgress(listener:(update:LocalSpeechUpdate)=>void):()=>void;
  prepareAudioEdit(sourcePath: string, blocks: AudioBlock[]): Promise<void>;
  saveAudioRecording(sourcePath: string | null, bytes: Uint8Array): Promise<{document: AudioDocument; tokens: AudioBlock[]}>;
  openAudioEdit(): Promise<AudioDocument | null>;
  transcribeAudioEdit(sourcePath: string, granularity: "word" | "phrase"): Promise<AudioBlock[]>;
  splitAudioEdit(sourcePath: string, block: AudioBlock): Promise<AudioBlock[]>;
  exportAudioEdit(sourcePath: string, blocks: AudioBlock[]): Promise<string | null>;
  alignMediaTime(request: MediaAlignmentRequest): Promise<MediaAlignmentResult>;
  setExportActive(active: boolean): void;
  selectExportDestination(sourceName: string, transparent: boolean): Promise<{id: string; path: string} | null>;
  discardExportDestination(id: string): void;
  beginOfflineExport(options: OfflineExportOptions, composite?: CompositeExportRequest, destinationId?: string): Promise<OfflineExportSession | null>;
  beginExportEstimate(options: OfflineExportOptions, composite?: CompositeExportRequest): Promise<OfflineExportSession | null>;
  writeOfflineExportFrame(id: string, segment: number, frame: number, rgba: Uint8Array): Promise<void>;
  gpuExportAvailable: boolean;
  nativePreviewRequired: boolean;
  nativeExportRequired: boolean;
  nativeHudAvailable: boolean;
  nativeMainMapRequired: boolean;
  nativeMapTransport?: InteractiveMapTransport;
  nativeMapExportAvailable: boolean;
  softwareNativeMapExportAvailable: boolean;
  amfNativeMapExportAvailable: boolean;
  openNativeMap(id: string, width: number, height: number, visibility: NativeBasemapVisibility,
    annotations: FeatureCollection<Geometry>, preview?: boolean): Promise<boolean>;
  moveNativeMap(id: string, camera: InteractiveMapCamera, refresh?: boolean): void;
  updateNativeMapAnnotations(id: string, annotations: FeatureCollection<Geometry>): void;
  updateNativeMapOverlay(id: string, layer: InteractiveMapOverlay, features: FeatureCollection<Geometry>): void;
  updateNativeMapTransit(id: string, stations: FeatureCollection<Geometry>): void;
  setNativeMapTransitVisible(id: string, visible: boolean): void;
  setNativeMapBasemapVisibility(id: string, visibility: NativeBasemapVisibility): void;
  selectNativeMapTransit(id: string): void;
  meterNativeMapTerrain(id: string): void;
  setNativeMapHDRHeadroom(id: string, headroom: number): void;
  updateNativeMapFootprints(id: string, coordinates: Float64Array | readonly (readonly (readonly [number, number])[])[], coarse?: boolean): void;
  openNativeHud(id: string, trajectory?: NativeTrailInput): Promise<boolean>;
  updateNativeHud(id: string, frame: PreviewHudFrame | null): void;
  closeNativeHud(id: string): void;
  closeNativeMap(id: string): void;
  amfGpuExportAvailable: boolean;
  runGpuExport(id: string, options: OfflineExportOptions, request: CompositeExportRequest, snapshot: GpuOverlayRequest | NativeGpuOverlayRequest | null, estimate?: boolean, destinationId?: string): Promise<GpuExportResult | null>;
  cancelGpuExport(id: string): Promise<void>;
  onGpuExportProgress(listener: (id: string, progress: number) => void): () => void;
  onGpuOverlayStart(listener: (start: GpuOverlayStart) => void): () => void;
  finishOfflineExportSegment(id: string, segment: number): Promise<OfflineExportSegment>;
  completeOfflineExport(id: string): Promise<string[]>;
  cancelOfflineExport(id: string): Promise<void>;
  getDisplayHDR(): Promise<DisplayHDRInfo | null>;
  readonly settings: AppSettings;
  saveSettings(settings: AppSettings): string | null;
  onMenuAction(listener: (action: MenuAction) => void): () => void;
  updateMenuState(state: MenuState): void;
  onScrollSource(listener: (source: ScrollSource) => void): () => void;
  identifyWheelFromDeltas: boolean;
  setMapScrollTarget?(active: boolean): void;
  onMapScrollGesture(listener: (gesture: MapScrollGesture) => void): () => void;
  readonly workspaceState: Record<string, unknown>;
  readonly cacheDirectory: string;
  saveWorkspaceState(state: Record<string, unknown>): Promise<string | null>;
  openCacheDirectory(): Promise<string>;
  getCacheUsage(): Promise<{ bytes: number; entries: number }>;
  listBuildingCache(source: string): Promise<string[]>;
  readBuildingCache(source: string, key: string): Promise<string | null>;
  writeBuildingCache(source: string, batch: string): Promise<boolean>;
  loadCachedMedia(): Promise<MediaSource | null>;
  loadMapResource(url: string, requestId?: string): Promise<Uint8Array>;
  cancelMapResource(requestId: string): void;
  processTrajectoryColumns(query: TrajectoryColumnQuery): Promise<DerivedTrajectoryColumns | [number, number]>;
  queryDatasetTimeline(id: number, query: TimelineMetricQuery): Promise<Float64Array>;
  queryDatasetFootprint(id: number, view: FootprintLodView, excluded?: readonly (readonly [number, number])[]): Promise<FootprintLodResult>;
  releaseNativeDataset(id: number): void;
  queryTimelineMetrics(id: number, query: TimelineMetricQuery, samples?: TimelineMetricDataset): Promise<Float64Array>;
  closeTimelineMetrics(id: number): void;
  detectFlights(id: string, coordinates: Float64Array, timestamps: Float64Array, altitudes: Float64Array,
    ground: Float64Array, threshold: number): Promise<Uint8Array>;
  beginFlightGround(dataset: number, session: number, resume?: FlightGroundResume): Promise<Float64Array>;
  sampleFlightGroundDay(requestId: string, dataset: number, session: number, end: number, zoom: number, tileUrl: string): Promise<void>;
  checkpointFlightGround(dataset: number, session: number): Promise<void>;
  classifyFlightGround(id: string, dataset: number, session: number, watermark: number, threshold: number): Promise<Uint8Array>;
  cancelFlightDetection(id: string): void;
  evaluateFootprintLod(id: number, view: FootprintLodView, samples?: FootprintLodSamples): Promise<FootprintLodResult>;
  closeFootprintLod(id: number): void;
  loadAnnotations(): Promise<{name:string; content:string} | null>;
  openAnnotations(): Promise<{name:string; content:string} | null>;
  saveAnnotations(content: string): Promise<void>;
  exportAnnotations(content: string, format: "json" | "kml"): Promise<string | null>;
  readonly platform: NodeJS.Platform;
  readonly appVersion: string;
  loadDefaultLocationCsv(): Promise<PointDataset | null>;
  openLocationCsv(): Promise<PointDataset | null>;
  loadAirports(force?: boolean): Promise<string>;
  loadAirportNameZh(icao: string): Promise<string | null>;
  loadConfirmedFlights(): Promise<ConfirmedFlightRecord[]>;
  confirmFlight(flight: ConfirmedFlightRecord): Promise<string>;
  deleteConfirmedFlight(id: string): Promise<void>;
  loadFlightScreeningCache(): Promise<FlightScreeningCache | null>;
  saveFlightScreeningCache(cache: FlightScreeningCache): Promise<void>;
  openMedia(): Promise<MediaSource | null>;
  loadMediaHeading(sourcePath: string): Promise<{times: Float64Array; headings: Float64Array}>;
  postMediaGps(id: string, request: MotionGpsRequest | null): void;
  onMediaGpsResult(listener: (update: MotionGpsUpdate) => void): () => void;
  onMediaGpsProgress(listener: (update: MotionGpsProgress) => void): () => void;
  transcribeMedia(sourcePath: string): Promise<SubtitleTrack>;
  saveSubtitles(sourcePath: string, track: SubtitleTrack): Promise<SavedSubtitleTrack>;
}

const bootstrap = ipcRenderer.sendSync("storage:bootstrap");
const bridge: DesktopBridge = Object.freeze({
  getLocalSpeechStatus: () => ipcRenderer.invoke("speech:status"),
  downloadSpeechModel: (id:string) => ipcRenderer.invoke("speech:download",id),
  selectSpeechModel: (role:"asr"|"aligner",id:string) => ipcRenderer.invoke("speech:select",role,id),
  addSpeechModelFolder: () => ipcRenderer.invoke("speech:folder"),
  openSpeechModelDirectory: () => ipcRenderer.invoke("speech:open-directory"),
  onLocalSpeechProgress: (listener:(update:LocalSpeechUpdate)=>void) => {
    const handler=(_event:Electron.IpcRendererEvent,update:LocalSpeechUpdate)=>listener(update);
    ipcRenderer.on("speech:progress",handler);return ()=>ipcRenderer.removeListener("speech:progress",handler);
  },
  prepareAudioEdit: (sourcePath: string, blocks: AudioBlock[]) => ipcRenderer.invoke("audio-edit:prepare", sourcePath, blocks),
  saveAudioRecording: (sourcePath: string | null, bytes: Uint8Array) => ipcRenderer.invoke("audio-edit:recording", sourcePath, bytes),
  openAudioEdit: () => ipcRenderer.invoke("audio-edit:open"),
  transcribeAudioEdit: (sourcePath: string, granularity: "word" | "phrase") => ipcRenderer.invoke("audio-edit:transcribe", sourcePath, granularity),
  splitAudioEdit: (sourcePath: string, block: AudioBlock) => ipcRenderer.invoke("audio-edit:split", sourcePath, block),
  exportAudioEdit: (sourcePath: string, blocks: AudioBlock[]) => ipcRenderer.invoke("audio-edit:export", sourcePath, blocks),
  alignMediaTime: (request: MediaAlignmentRequest) => ipcRenderer.invoke(ALIGN_MEDIA_CHANNEL, request),
  setExportActive: (active: boolean) => ipcRenderer.send("export:set-active", active),
  selectExportDestination: (sourceName: string, transparent: boolean) => ipcRenderer.invoke("export:select-destination", sourceName, transparent),
  discardExportDestination: (id: string) => ipcRenderer.send("export:discard-destination", id),
  beginOfflineExport: (options: OfflineExportOptions, composite?: CompositeExportRequest, destinationId?: string) =>
    ipcRenderer.invoke("export:offline-begin", options, composite, destinationId),
  beginExportEstimate: (options: OfflineExportOptions, composite?: CompositeExportRequest) => ipcRenderer.invoke("export:estimate-begin", options, composite),
  writeOfflineExportFrame: (id: string, segment: number, frame: number, rgba: Uint8Array) => ipcRenderer.invoke("export:offline-frame", id, segment, frame, rgba),
  gpuExportAvailable: bootstrap.gpuExportAvailable === true,
  nativePreviewRequired: bootstrap.nativePreviewRequired === true,
  nativeExportRequired: bootstrap.nativeExportRequired === true,
  nativeHudAvailable: bootstrap.gpuExportAvailable === true && Boolean(sharedTexture?.subtle),
  nativeMainMapRequired: bootstrap.nativeMainMapRequired === true,
  nativeMapTransport: bootstrap.nativeMapTransport === "rgba-pipe" ? "rgba-pipe"
    : bootstrap.nativeMapTransport === "dxgi" && sharedTexture?.subtle ? "dxgi" : undefined,
  nativeMapExportAvailable: bootstrap.nativeMapExportAvailable === true,
  softwareNativeMapExportAvailable: bootstrap.softwareNativeMapExportAvailable === true,
  amfNativeMapExportAvailable: bootstrap.amfNativeMapExportAvailable === true,
  openNativeMap: (id: string, width: number, height: number, visibility: NativeBasemapVisibility,
    annotations: FeatureCollection<Geometry>, preview?: boolean) =>
    ipcRenderer.invoke("native-map:open", id, width, height, visibility, annotations, preview),
  moveNativeMap: (id: string, camera: InteractiveMapCamera, refresh?: boolean) =>
    ipcRenderer.send("native-map:camera", id, camera, refresh),
  updateNativeMapAnnotations: (id: string, annotations: FeatureCollection<Geometry>) => ipcRenderer.send("native-map:annotations", id, annotations),
  updateNativeMapOverlay: (id: string, layer: InteractiveMapOverlay, features: FeatureCollection<Geometry>) =>
    ipcRenderer.send("native-map:overlay", id, layer, features),
  updateNativeMapTransit: (id: string, stations: FeatureCollection<Geometry>) => ipcRenderer.send("native-map:stations", id, stations),
  setNativeMapTransitVisible: (id: string, visible: boolean) => ipcRenderer.send("native-map:transit-visibility", id, visible),
  setNativeMapBasemapVisibility: (id: string, visibility: NativeBasemapVisibility) => ipcRenderer.send("native-map:basemap-visibility", id, visibility),
  selectNativeMapTransit: (id: string) => ipcRenderer.send("native-map:select-transit", id),
  meterNativeMapTerrain: (id: string) => ipcRenderer.send("native-map:meter-terrain", id),
  setNativeMapHDRHeadroom: (id: string, headroom: number) => ipcRenderer.send("native-map:hdr-headroom", id, headroom),
  updateNativeMapFootprints: (id: string, coordinates: Float64Array | readonly (readonly (readonly [number, number])[])[], coarse?: boolean) => ipcRenderer.send("native-map:footprints", id, coordinates, coarse),
  openNativeHud: (id: string, trajectory?: NativeTrailInput) => ipcRenderer.invoke("native-hud:open", id, trajectory),
  updateNativeHud: (id: string, frame: PreviewHudFrame | null) => ipcRenderer.send("native-hud:frame", id, frame),
  closeNativeHud: (id: string) => ipcRenderer.send("native-hud:close", id),
  closeNativeMap: (id: string) => ipcRenderer.send("native-map:close", id),
  amfGpuExportAvailable: bootstrap.amfGpuExportAvailable === true,
  runGpuExport: (id: string, options: OfflineExportOptions, request: CompositeExportRequest, snapshot: GpuOverlayRequest | NativeGpuOverlayRequest | null, estimate?: boolean, destinationId?: string) =>
    ipcRenderer.invoke("export:gpu-run", id, options, request, snapshot, estimate, destinationId),
  cancelGpuExport: (id: string) => ipcRenderer.invoke("export:gpu-cancel", id),
  onGpuExportProgress: (listener: (id: string, progress: number) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, id: string, progress: number) => listener(id, progress);
    ipcRenderer.on("export:gpu-progress", handler);
    return () => ipcRenderer.removeListener("export:gpu-progress", handler);
  },
  onGpuOverlayStart: (listener: (start: GpuOverlayStart) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, start: GpuOverlayStart) => listener(start);
    ipcRenderer.on("export:gpu-overlay-start", handler);
    return () => ipcRenderer.removeListener("export:gpu-overlay-start", handler);
  },
  finishOfflineExportSegment: (id: string, segment: number) => ipcRenderer.invoke("export:offline-segment", id, segment),
  completeOfflineExport: (id: string) => ipcRenderer.invoke("export:offline-complete", id),
  cancelOfflineExport: (id: string) => ipcRenderer.invoke("export:offline-cancel", id),
  getDisplayHDR: () => ipcRenderer.invoke("display:hdr"),
  settings: bootstrap.settings,
  saveSettings: (settings: AppSettings) => ipcRenderer.sendSync("settings:save", settings),
  onMenuAction: (listener: (action: MenuAction) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, action: MenuAction) => listener(action);
    ipcRenderer.on(MENU_ACTION_CHANNEL, handler);
    return () => { ipcRenderer.removeListener(MENU_ACTION_CHANNEL, handler); };
  },
  updateMenuState: (state: MenuState) => ipcRenderer.send(MENU_STATE_CHANNEL, state),
  onScrollSource: (listener: (source: ScrollSource) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, source: ScrollSource) => listener(source);
    ipcRenderer.on(SCROLL_SOURCE_CHANNEL, handler);
    return () => { ipcRenderer.removeListener(SCROLL_SOURCE_CHANNEL, handler); };
  },
  identifyWheelFromDeltas: process.platform === "win32",
  ...(process.platform === "win32" ? { setMapScrollTarget: (active: boolean) => ipcRenderer.send(MAP_SCROLL_TARGET_CHANNEL, active) } : {}),
  onMapScrollGesture: (listener: (gesture: MapScrollGesture) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, gesture: MapScrollGesture) => listener(gesture);
    ipcRenderer.on(MAP_SCROLL_GESTURE_CHANNEL, handler);
    return () => { ipcRenderer.removeListener(MAP_SCROLL_GESTURE_CHANNEL, handler); };
  },
  workspaceState: bootstrap.state,
  cacheDirectory: bootstrap.directory,
  saveWorkspaceState: (state: Record<string, unknown>) => ipcRenderer.invoke("workspace:save", state),
  openCacheDirectory: () => ipcRenderer.invoke("cache:open"),
  getCacheUsage: () => ipcRenderer.invoke("cache:usage"),
  listBuildingCache: (source: string) => ipcRenderer.invoke("cache:buildings-list", source),
  readBuildingCache: (source: string, key: string) => ipcRenderer.invoke("cache:buildings-read", source, key),
  writeBuildingCache: (source: string, batch: string) => ipcRenderer.invoke("cache:buildings-write", source, batch),
  loadCachedMedia: () => ipcRenderer.invoke("cache:media"),
  loadMapResource: (url: string, requestId?: string) => ipcRenderer.invoke("cache:map", url, requestId),
  cancelMapResource: (requestId: string) => ipcRenderer.send("cache:map-cancel", requestId),
  processTrajectoryColumns: (query: TrajectoryColumnQuery) => ipcRenderer.invoke("trajectory:columns", query),
  queryDatasetTimeline: (id: number, query: TimelineMetricQuery) => ipcRenderer.invoke("dataset:timeline", id, query),
  queryDatasetFootprint: (id: number, view: FootprintLodView, excluded?: readonly (readonly [number, number])[]) =>
    ipcRenderer.invoke("dataset:footprint", id, view, excluded),
  releaseNativeDataset: (id: number) => ipcRenderer.send("dataset:release", id),
  queryTimelineMetrics: (id: number, query: TimelineMetricQuery, samples?: TimelineMetricDataset) =>
    ipcRenderer.invoke("timeline:metrics", id, query, samples),
  closeTimelineMetrics: (id: number) => ipcRenderer.send("timeline:close-metrics", id),
  detectFlights: (id: string, coordinates: Float64Array, timestamps: Float64Array, altitudes: Float64Array,
    ground: Float64Array, threshold: number) =>
    ipcRenderer.invoke("flights:detect", id, coordinates, timestamps, altitudes, ground, threshold),
  beginFlightGround: (dataset: number, session: number, resume?: FlightGroundResume) =>
    ipcRenderer.invoke("flights:ground-begin", dataset, session, resume),
  sampleFlightGroundDay: (requestId: string, dataset: number, session: number, end: number, zoom: number, tileUrl: string) =>
    ipcRenderer.invoke("flights:ground-day", requestId, dataset, session, end, zoom, tileUrl),
  checkpointFlightGround: (dataset: number, session: number) =>
    ipcRenderer.invoke("flights:ground-checkpoint", dataset, session),
  classifyFlightGround: (id: string, dataset: number, session: number, watermark: number, threshold: number) =>
    ipcRenderer.invoke("flights:ground-classify", id, dataset, session, watermark, threshold),
  cancelFlightDetection: (id: string) => ipcRenderer.send("flights:cancel-detection", id),
  evaluateFootprintLod: (id: number, view: FootprintLodView, samples?: FootprintLodSamples) =>
    ipcRenderer.invoke(FOOTPRINT_LOD_CHANNEL, id, view, samples),
  closeFootprintLod: (id: number) => ipcRenderer.send(CLOSE_FOOTPRINT_LOD_CHANNEL, id),
  loadAnnotations: () => ipcRenderer.invoke("annotations:load"),
  openAnnotations: () => ipcRenderer.invoke("annotations:open"),
  saveAnnotations: (content: string) => ipcRenderer.invoke("annotations:save", content),
  exportAnnotations: (content: string, format: "json" | "kml") => ipcRenderer.invoke("annotations:export",content,format),
  platform: process.platform,
  appVersion: "0.1.0",
  loadDefaultLocationCsv: () =>
    ipcRenderer.invoke(
      LOAD_DEFAULT_LOCATION_CSV_CHANNEL,
    ) as Promise<PointDataset | null>,
  openLocationCsv: () =>
    ipcRenderer.invoke(OPEN_LOCATION_CSV_CHANNEL) as Promise<PointDataset | null>,
  loadAirports: (force = false) =>
    ipcRenderer.invoke("data:airports", force) as Promise<string>,
  loadAirportNameZh: (icao: string) =>
    ipcRenderer.invoke("data:airport-name-zh", icao) as Promise<string | null>,
  loadConfirmedFlights: () => ipcRenderer.invoke("flights:confirmed-list") as Promise<ConfirmedFlightRecord[]>,
  confirmFlight: (flight: ConfirmedFlightRecord) => ipcRenderer.invoke("flights:confirm", flight) as Promise<string>,
  deleteConfirmedFlight: (id: string) => ipcRenderer.invoke("flights:delete-confirmed", id) as Promise<void>,
  loadFlightScreeningCache: () => ipcRenderer.invoke("flights:screening-cache") as Promise<FlightScreeningCache | null>,
  saveFlightScreeningCache: (cache: FlightScreeningCache) => ipcRenderer.invoke("flights:save-screening-cache", cache) as Promise<void>,
  postMediaGps: (id: string, request: MotionGpsRequest | null) => ipcRenderer.send(POST_GPS_CHANNEL, id, request),
  onMediaGpsProgress: (listener: (update: MotionGpsProgress) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, update: MotionGpsProgress) => listener(update);
    ipcRenderer.on(GPS_PROGRESS_CHANNEL, handler);
    return () => ipcRenderer.removeListener(GPS_PROGRESS_CHANNEL, handler);
  },
  onMediaGpsResult: (listener: (update: MotionGpsUpdate) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, update: MotionGpsWireUpdate) => {
      listener("error" in update ? update : { id: update.id, result: "nativeDatasetId" in update.result ? update.result : unpackMotionGpsResult(update.result) });
    };
    ipcRenderer.on(GPS_RESULT_CHANNEL, handler);
    return () => ipcRenderer.removeListener(GPS_RESULT_CHANNEL, handler);
  },
  openMedia: () => ipcRenderer.invoke(OPEN_MEDIA_CHANNEL) as Promise<MediaSource | null>,
  loadMediaHeading: (sourcePath: string) => ipcRenderer.invoke("media:orientation-heading", sourcePath),
  transcribeMedia: (sourcePath: string) =>
    ipcRenderer.invoke(TRANSCRIBE_MEDIA_CHANNEL, sourcePath) as Promise<SubtitleTrack>,
  saveSubtitles: (sourcePath: string, track: SubtitleTrack) =>
    ipcRenderer.invoke(
      SAVE_SUBTITLES_CHANNEL,
      sourcePath,
      track,
    ) as Promise<SavedSubtitleTrack>,
});

contextBridge.exposeInMainWorld("replaymod", bridge);
