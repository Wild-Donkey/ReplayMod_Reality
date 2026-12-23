import { loadMapBytes } from "../../shared/mapResource";
import { elevationTileJSON } from "../../../shared/elevationSource";

export async function loadTerrainBytes(url: string, signal: AbortSignal) {
  const response = await fetch(url, {signal});
  if (!response.ok) throw new Error(`地形服务返回 HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function loadTerrainMetadata(apiKey: string, signal: AbortSignal): Promise<{tileUrl:string;zoom:number}> {
  const metadata = await loadTerrainTileJSON("terrain-rgb-v2", apiKey, signal);
  return {tileUrl:metadata.tiles[0],zoom:Math.min(12,metadata.maxzoom??12)};
}

export async function loadTerrainTileJSON(dataset: "terrain-rgb-v2" | "ocean-rgb", apiKey: string, signal: AbortSignal) {
  const url = elevationTileJSON(dataset, apiKey);
  try {
    const bytes = await (window.replaymod ? loadMapBytes(url, signal) : loadTerrainBytes(url, signal));
    signal.throwIfAborted();
    const metadata = JSON.parse(new TextDecoder().decode(bytes)) as {
      tiles: string[]; minzoom?: number; maxzoom?: number; attribution?: string;
    };
    if (!metadata.tiles?.length) throw new Error("地形服务未返回图块地址");
    return metadata;
  } catch (cause) {
    signal.throwIfAborted();
    const detail = cause instanceof Error ? cause.message.replaceAll(url, `${new URL(url).origin}${new URL(url).pathname}`) : String(cause);
    throw new Error(`读取地形图块索引 ${dataset}/tiles.json 失败。 ${detail}`, {cause});
  }
}
