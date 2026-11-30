import { useCallback, useState, type Dispatch, type SetStateAction } from "react";
import maplibregl from "maplibre-gl";
import { TRANSIT_TILE_ORIGIN } from "../../shared/transitTiles";
import { loadMapBytes } from "./mapResource";

const state: Record<string, unknown> = { ...window.replaymod?.workspaceState };
let timer: ReturnType<typeof setTimeout> | undefined;
let failure = "";
export const cacheError = () => failure;
const flush = () => {
  clearTimeout(timer);
  failure = window.replaymod?.saveWorkspaceState(state) ?? "";
};
window.addEventListener("beforeunload", flush);
export function readCached<T>(key: string, fallback: T): T {
  return Object.hasOwn(state, key) ? state[key] as T : fallback;
}
export function writeCached(key: string, value: unknown) {
  state[key] = value;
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
