import {spawn} from "node:child_process";
import {delimiter} from "node:path";
import type {Readable} from "node:stream";
import {createInterface} from "node:readline";
import {MessageChannelMain, type WebFrameMain} from "electron";
import {assertCanStartChild, trackChild} from "../../../../packages/media/src/childProcesses";
import type {InteractiveMapOverlay} from "../shared/nativeMapStyle";
import type {InteractiveMapCamera, InteractiveMapTransport, MacPixelFrame, WindowsSharedFrame} from "../shared/interactiveFrame";

type TextureMessage = ({frame: null} | (Omit<WindowsSharedFrame, "pixelFormat"> & {format: number})) &
  {completed?: number};

type TextureTarget = {
  executable: string;
  target: WebFrameMain; displayPid: number; canvasId: string; onError: (error: unknown) => void;
};
type MapTextureInput = {transport: InteractiveMapTransport; libraries: string; width: number; height: number; scale: number; style: string; cachePath?: string;
  preview?: boolean};

export function openInteractiveMapTexture(options: TextureTarget & MapTextureInput) {
  const stream = openInteractiveTexture(options, options);
  let lastCamera: string | undefined;
  return {
    submit(camera: InteractiveMapCamera, refresh = false) {
      const command = `camera ${camera.join(" ")}`;
      if (command === lastCamera && !refresh) return false;
      stream.submit(lastCamera = command);
      return true;
    },
    updateAnnotations(json: string) { stream.updateFeatures("annotations", json, lastCamera); },
    updateOverlay(layer: InteractiveMapOverlay, json: string) { stream.updateFeatures(layer, json, lastCamera); },
    updateFootprints(json: string) { stream.updateFeatures("footprints", json, lastCamera); },
    updateTransit(json: string) { stream.updateFeatures("stations", json, lastCamera); },
    setTransitVisible(visible: boolean) { stream.updateFeatures("transit-visibility", visible ? "1" : "0", lastCamera); },
    setBasemapVisibility(layers: string) { stream.updateFeatures("basemap-visibility", layers, lastCamera); },
    selectTransit() { stream.updateFeatures("select-transit", "1", lastCamera); },
    meterTerrain() { stream.updateFeatures("meter-terrain", "1", lastCamera); },
    setHdrHeadroom(headroom: number) {
      if (options.transport === "dxgi") stream.updateFeatures("hdr-headroom", String(headroom), lastCamera);
    },
    close: stream.close,
  };
}

export function openInteractiveTexture(options: TextureTarget, map?: MapTextureInput, init?: Iterable<string>) {
  assertCanStartChild();
  const {executable, target, displayPid, canvasId, onError} = options;
  const {port1, port2} = new MessageChannelMain();
  target.postMessage("native-map:textures", canvasId, [port2]);
  const macPixels = map?.transport === "rgba-pipe";
  const args = macPixels && map ? ["--interactive-map", String(map.width), String(map.height), String(map.scale),
    ...(map.preview ? ["preview"] : [])]
    : map ? ["--interactive-map", String(map.width), String(map.height), String(map.scale), String(displayPid),
    ...(map.preview ? ["preview"] : [])]
    : ["--interactive-hud", String(displayPid)];
  const child = trackChild(spawn(executable, args, {
    windowsHide: true,
    ...(macPixels ? {stdio: ["pipe", "pipe", "pipe", "pipe"] as const} : {}), env: map ? {...process.env, PATH: `${map.libraries}${delimiter}${process.env.PATH ?? ""}`,
      REPLAYMOD_NATIVE_MAP_CACHE: map.cachePath ?? process.env.REPLAYMOD_NATIVE_MAP_CACHE} : undefined,
  }));
  const pixels = macPixels ? (child.stdio[3] as Readable)[Symbol.asyncIterator]() : undefined;

  async function readPixels(size: number) {
    const output = new Uint8ClampedArray(size);
    let offset = 0;
    while (offset < size) {
      const chunk = await pixels!.next();
      if (chunk.done || chunk.value.length > size - offset) throw new Error("Incomplete native map pixels");
      output.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    return output;
  }

  let pending: string | undefined;
  type Update = InteractiveMapOverlay | "annotations" | "footprints" | "stations" | "transit-visibility" | "basemap-visibility" | "select-transit" | "meter-terrain" | "hdr-headroom";
  const pendingFeatures = new Map<Update, string>();
  let submitted = 0;
  let completed = 0;
  let polling = false;
  const leased = new Set<number>();
  const maxLeases = 2;
  let closed = false;
  let initializing = init !== undefined;
  let acknowledge: ReturnType<typeof setTimeout> | undefined;
  let tick: ReturnType<typeof setTimeout> | undefined;
  let idleTick = false;
  let diagnostic = "";
  const progressive = Boolean(map && !map.preview);

  const closeTransport = () => {
    clearTimeout(acknowledge);
    port1.close();
    child.stdin.end();
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(tick);
    if (!leased.size && !polling) closeTransport();
  };
  const fail = (error: unknown) => {
    if (closed) return;
    close();
    onError(error);
  };
  const giveBack = (frame: number) => {
    clearTimeout(acknowledge);
    acknowledge = undefined;
    leased.delete(frame);
    if (!macPixels) child.stdin.write(`release ${frame}\n`);
    if (closed && !leased.size && !polling) closeTransport();
    else schedule();
  };
  const schedule = () => {
    const busy = Boolean(pending || submitted > completed);
    if (closed || initializing || tick || (!pending && (polling || leased.size >= maxLeases || (!busy && !progressive)))) return;
    idleTick = !busy;
    tick = setTimeout(() => {
      tick = undefined;
      if (pending) {
        for (const [kind, data] of pendingFeatures) child.stdin.write(`${kind} ${data}\n`);
        pendingFeatures.clear();
        child.stdin.write(`${pending}\n`);
        pending = undefined;
        submitted++;
      }
      if ((!progressive && submitted <= completed) || polling) return;
      if (leased.size < maxLeases) {
        polling = true;
        child.stdin.write("poll\n");
      } else if (!acknowledge) {
        acknowledge = setTimeout(() => fail(new Error("地图纹理未收到 GPU 释放确认")), 8000);
      }
    }, busy ? 16 : 60);
    tick.unref();
  };
  child.stdin.on("error", fail);
  child.stderr.on("data", (data: Buffer) => { diagnostic = (diagnostic + data.toString()).slice(-4096); });
  child.on("error", fail);
  child.on("close", code => {
    leased.clear();
    polling = false;
    fail(new Error(`原生地图进程退出 (${code}) ${diagnostic.trim()}`));
    closeTransport();
  });
  port1.on("message", ({data}) => {
    if (!leased.has(data?.frame)) return;
    giveBack(data.frame);
    if (typeof data.error === "string") fail(new Error(data.error));
  });
  port1.once("close", () => {
    leased.clear();
    polling = false;
    close();
    child.stdin.end();
  });
  port1.start();
  createInterface({input: child.stdout}).on("line", async line => {
    let receiving: number | null = null;
    try {
      const message = JSON.parse(line) as TextureMessage;
      let pixelData: MacPixelFrame["pixels"] | undefined;
      if (macPixels && message.frame !== null) {
        if (![message.width, message.height].every(size => Number.isInteger(size) && size >= 1 && size <= 4096)) {
          throw new Error("Invalid native map frame dimensions");
        }
        pixelData = await readPixels(message.width * message.height * 4);
      }
      polling = false;
      if (closed) {
        if (message.frame !== null) giveBack(message.frame);
        else if (!leased.size) closeTransport();
        return;
      }
      completed = Math.max(completed, message.completed ?? message.frame ?? 0);
      if (message.frame === null) { schedule(); return; }
      receiving = message.frame;
      leased.add(receiving);
      const pixelFormat = message.format === 87 ? "bgra" : message.format === 28 ? "rgba"
        : message.format === 10 ? "rgbaf16" : undefined;
      if (!pixelFormat) throw new Error(`不支持的原生地图纹理格式 ${message.format}`);
      const shared: WindowsSharedFrame | MacPixelFrame = pixelData
        ? {...message, pixelFormat, pixels: pixelData} : {...message, pixelFormat};
      port1.postMessage(shared);
      if (leased.size >= maxLeases && submitted > completed) {
        acknowledge = setTimeout(() => fail(new Error("地图纹理未收到 GPU 释放确认")), 8000);
      } else schedule();
    } catch (error) {
      polling = false;
      if (receiving !== null) giveBack(receiving);
      fail(error);
    }
  });
  if (map) child.stdin.write(`${map.style}\n`);
  if (init) void (async () => {
    for (const chunk of init) {
      if (closed) return;
      await new Promise<void>((resolve, reject) => child.stdin.write(chunk, error => error ? reject(error) : resolve()));
    }
    initializing = false;
    schedule();
  })().catch(fail);
  return {
    submit(command: string) {
      if (closed) return;
      if (idleTick) {
        clearTimeout(tick);
        tick = undefined;
        idleTick = false;
      }
      pending = command;
      schedule();
    },
    updateFeatures(kind: Update, json: string, lastCamera: string | undefined) {
      if (closed) return;
      pendingFeatures.set(kind, json);
      pending ??= lastCamera;
      schedule();
    },
    close,
  };
}
