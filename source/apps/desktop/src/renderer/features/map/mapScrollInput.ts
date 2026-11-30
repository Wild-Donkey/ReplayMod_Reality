import type { Map as MapLibreMap } from "maplibre-gl";
import type { ScrollSource } from "../../../shared/scrollInput";

type ChromiumWheelEvent = WheelEvent & { readonly wheelDeltaY?: number };

function isNotchedWheel(event: ChromiumWheelEvent) {
  if (event.deltaX || !event.deltaY) return false;
  if (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL) return true;
  // Windows reports 120 units per notch. Blink may expose the count in
  // native or CSS pixels depending on which path produced the wheel event.
  const ticks = Math.abs((event.wheelDeltaY ?? 0) / 120);
  const wholeNotch = (value: number) => value >= 0.98 && Math.abs(value - Math.round(value)) < 0.02;
  return wholeNotch(ticks) || wholeNotch(ticks * window.devicePixelRatio);
}

export function installMapScrollInput(map: MapLibreMap) {
  const canvas = map.getCanvasContainer();
  const desktop = window.replaymod;
  let source: ScrollSource = "unknown";
  const stopSource = desktop?.onScrollSource(next => { source = next; });
  // Keep a single camera transition across consecutive input frames. Each
  // moveend otherwise runs the map's persistence and layer refresh handlers.
  const ease = { easeId: "replay-trackpad", duration: 64, essential: true };
  let pendingCenter: ReturnType<MapLibreMap["getCenter"]> | undefined;
  let pendingZoom: number | undefined;
  let frame: number | undefined;
  let panX = 0, panY = 0, zoom = 0;
  let anchor: [number, number] = [0, 0];
  const endGesture = () => { pendingCenter = undefined; pendingZoom = undefined; };
  map.on("moveend", endGesture);
  const flush = () => {
    frame = undefined;
    const dx = panX, dy = panY, delta = zoom;
    panX = panY = zoom = 0;
    if (delta) {
      pendingCenter = undefined;
      pendingZoom = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), (pendingZoom ?? map.getZoom()) + delta));
      map.easeTo({ ...ease, zoom: pendingZoom, around: map.unproject(anchor) });
    } else if (dx || dy) {
      pendingZoom = undefined;
      const point = map.project(pendingCenter ?? map.getCenter());
      pendingCenter = map.unproject([point.x + dx, point.y + dy]);
      map.easeTo({ ...ease, center: pendingCenter });
    }
  };
  const queue = () => { frame ??= requestAnimationFrame(flush); };
  const pan = (dx: number, dy: number) => { panX += dx; panY += dy; queue(); };
  const stopGesture = desktop?.onMapScrollGesture?.(({ dx, dy, zoomDelta, x, y }) => {
    if (!zoomDelta) { pan(dx, dy); return; }
    const rect = canvas.getBoundingClientRect();
    zoom += 2 * zoomDelta;
    anchor = [x - rect.left, y - rect.top];
    queue();
  });

  const listeners = new AbortController();
  const { signal } = listeners;
  const setTarget = desktop?.setMapScrollTarget;
  let active = false;
  const target = (next: boolean) => {
    if (!setTarget || active === next) return;
    active = next;
    setTarget(next);
  };
  canvas.addEventListener("wheel", event => {
    target(true);
    // Chromium emits trackpad pinch as Ctrl+wheel. MapLibre handles zoom.
    if (event.ctrlKey || source === "mouse-wheel" ||
        (source === "unknown" && desktop?.identifyWheelFromDeltas && isNotchedWheel(event))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    const mode = event.deltaMode;
    const lineScale = mode === WheelEvent.DOM_DELTA_LINE ? 40 : 1;
    const page = mode === WheelEvent.DOM_DELTA_PAGE;
    pan(event.deltaX * (page ? canvas.clientWidth : lineScale), event.deltaY * (page ? canvas.clientHeight : lineScale));
  }, { capture: true, passive: false, signal });

  if (setTarget) {
    const enter = () => target(true);
    const leave = () => target(false);
    const focus = () => {
      // Refresh hit testing after Chromium activates the window.
      requestAnimationFrame(() => {
        if (!signal.aborted && document.hasFocus()) target(canvas.matches(":hover"));
      });
    };
    canvas.addEventListener("pointerenter", enter, { signal });
    canvas.addEventListener("pointermove", enter, { signal });
    canvas.addEventListener("pointerleave", leave, { signal });
    window.addEventListener("focus", focus, { signal });
    focus();
  }
  return () => {
    listeners.abort();
    if (frame !== undefined) cancelAnimationFrame(frame);
    map.off("moveend", endGesture);
    target(false);
    stopGesture?.();
    stopSource?.();
  };
}
