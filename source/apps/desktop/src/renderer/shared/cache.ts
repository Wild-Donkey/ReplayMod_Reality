import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import maplibregl from "maplibre-gl";
import { TRANSIT_TILE_ORIGIN } from "../../shared/transitTiles";
import { loadMapBytes } from "./mapResource";

const state: Record<string, unknown> = { ...window.replaymod?.workspaceState };
const viewportKeys = new Set(["map-camera","timeline-view","timeline-media-view","currentTime"]);
let timer: ReturnType<typeof setTimeout> | undefined;
let viewportTimer: ReturnType<typeof setTimeout> | undefined;
let viewportUpdates: Record<string,unknown> = {};
let failure = "";
let saveRevision = 0;
export const cacheError = () => failure;
const flush = async () => {
  if (timer === undefined) return;
  clearTimeout(timer);
  timer = undefined;
  const revision = ++saveRevision;
  try {
    const error = await window.replaymod?.saveWorkspaceState(state);
    if (revision === saveRevision) failure = error ?? "";
  } catch (error) {
    if (revision === saveRevision) failure = String(error);
  }
};
function takeViewportUpdates() {
  clearTimeout(viewportTimer);
  viewportTimer = undefined;
  const updates = viewportUpdates;
  viewportUpdates = {};
  return updates;
}
const flushViewport = async () => {
  const updates = takeViewportUpdates();
  try { failure = await window.replaymod?.saveViewportState?.(updates) ?? ""; }
  catch (error) { failure = String(error); }
};
window.addEventListener("beforeunload", () => {
  if (viewportTimer !== undefined) {
    try { failure = window.replaymod?.flushViewportState?.(takeViewportUpdates()) ?? ""; }
    catch (error) { failure = String(error); }
  }
  if (timer === undefined) return;
  clearTimeout(timer);
  timer = undefined;
  try { failure = window.replaymod?.flushWorkspaceState?.(state) ?? ""; }
  catch (error) { failure = String(error); }
});
export function readCached<T>(key: string, fallback: T): T {
  return Object.hasOwn(state, key) ? state[key] as T : fallback;
}
export function writeCached(key: string, value: unknown) {
  state[key] = value;
  if (viewportKeys.has(key)) {
    if (window.replaymod?.saveViewportState) {
      viewportUpdates[key] = value;
      viewportTimer ??= setTimeout(flushViewport, 350);
      return;
    }
  }
  clearTimeout(timer);
  timer = setTimeout(flush, 500);
}
export function useCachedState<T>(key: string, fallback: T): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readCached(key, fallback));
  const update = useCallback<Dispatch<SetStateAction<T>>>(next => {
    setValue(previous => {
      const result = typeof next === "function" ? (next as (value: T) => T)(previous) : next;
      writeCached(key, result);
      return result;
    });
  }, [key]);
  return [value, update];
}

if (window.replaymod) {
  maplibregl.addProtocol("replaymap", async (request, abortController) => {
    const bytes = await loadMapBytes(request.url.replace(/^replaymap:/, "https:"), abortController.signal);
    const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer : bytes.slice().buffer;
    return { data: request.type === "json" ? JSON.parse(new TextDecoder().decode(bytes))
      : request.type === "string" ? new TextDecoder().decode(bytes) : buffer };
  });
}
export const cachedMapRequest = (url: string) => ({
  url: window.replaymod && (url.startsWith("https://api.maptiler.com/") || url.startsWith(`${TRANSIT_TILE_ORIGIN}/tiles/`))
    ? url.replace(/^https:/, "replaymap:") : url,
});
