import type {FeatureCollection, Geometry} from "geojson";
import type {InteractiveMapCamera} from "../../../shared/interactiveFrame";
import type {ReplayScene} from "../../render-engine/ReplayScene";
import {getHDRState, watchDisplayHDR} from "../../shared/displayHDR";

type Snapshot = ReplayScene["current"];

export function createNativeMapSession(bridge: NonNullable<Window["replaymod"]>, canvas: HTMLCanvasElement, scene: ReplayScene, options: {
  preview?: boolean;
  annotations(snapshot: Snapshot): FeatureCollection<Geometry>;
  extraAnnotationsChanged?(before: Snapshot, after: Snapshot): boolean;
  hdrVisible?(): boolean;
  onOpen?(id: string, initial: Snapshot): void;
  onScene?(id: string, before: Snapshot, after: Snapshot): void;
  onFrame(first: boolean): void;
  onFailure(): void;
}) {
  let id: string | undefined;
  let opened = false;
  let ready = false;
  let headroom = 1;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let previous = scene.current;

  const close = () => {
    clearTimeout(deadline);
    deadline = undefined;
    if (id) bridge.closeNativeMap(id);
    id = undefined;
    opened = ready = false;
  };
  const fail = () => {
    if (!id) return;
    close();
    options.onFailure();
  };
  const waitForFirstFrame = () => {
    if (id && !ready && deadline === undefined) deadline = setTimeout(fail, 20_000);
  };
  const syncHDR = () => {
    if (!opened || !id || bridge.nativeMapTransport !== "dxgi") return;
    const display = getHDRState();
    const next = display.active && (options.hdrVisible?.() ?? true)
      ? Math.max(1, Math.min(16, display.headroom)) : 1;
    if (headroom === next) return;
    headroom = next;
    bridge.setNativeMapHDRHeadroom(id, headroom);
  };
  const syncScene = (id: string, before: Snapshot, after: Snapshot) => {
    const {roads, buildings, elevation, annotations} = after.visibility;
    if (before.visibility.roads !== roads || before.visibility.buildings !== buildings || before.visibility.elevation !== elevation) {
      bridge.setNativeMapBasemapVisibility(id, after.visibility);
    }
    if (before.annotationGeometry !== after.annotationGeometry || before.visibility.annotations !== annotations ||
        options.extraAnnotationsChanged?.(before, after)) {
      bridge.updateNativeMapAnnotations(id, options.annotations(after));
    }
  };
  const receive = () => {
    if (!opened) return;
    clearTimeout(deadline);
    deadline = undefined;
    const first = !ready;
    ready = true;
    options.onFrame(first);
  };
  const unsubscribe = scene.subscribe(snapshot => {
    const before = previous;
    previous = snapshot;
    if (!opened || !id) return;
    syncScene(id, before, snapshot);
    options.onScene?.(id, before, snapshot);
  });
  canvas.addEventListener("native-map-frame", receive);
  canvas.addEventListener("native-map-failed", fail);
  const stopWatchingHDR = bridge.nativeMapTransport === "dxgi" ? watchDisplayHDR(syncHDR) : undefined;

  return {
    get openedId() { return opened ? id : undefined; },
    get ready() { return ready; },
    open(width: number, height: number, scale = 1) {
      close();
      const next = `replay-map-${crypto.randomUUID()}`;
      id = canvas.id = next;
      headroom = 1;
      const initial = scene.current;
      if (!options.preview) waitForFirstFrame();
      void bridge.openNativeMap(next, width, height, initial.visibility, options.annotations(initial), options.preview, scale).then(available => {
        if (id !== next) return;
        if (!available) { fail(); return; }
        opened = true;
        syncScene(next, initial, scene.current);
        options.onOpen?.(next, initial);
        syncHDR();
      }).catch(error => {
        if (id !== next) return;
        console.warn("Native map unavailable", error);
        fail();
      });
    },
    move(camera: InteractiveMapCamera, refresh = false) {
      if (opened && id) bridge.moveNativeMap(id, camera, refresh);
    },
    syncHDR,
    waitForFirstFrame,
    dispose() {
      close();
      unsubscribe();
      stopWatchingHDR?.();
      canvas.removeEventListener("native-map-frame", receive);
      canvas.removeEventListener("native-map-failed", fail);
    },
  };
}
