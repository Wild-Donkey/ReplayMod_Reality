export interface MapFrameTarget {
  on(event: "idle" | "error" | "sourcedata", listener: () => void): unknown;
  off(event: "idle" | "error" | "sourcedata", listener: () => void): unknown;
  loaded(): boolean;
  isStyleLoaded(): boolean | void;
  areTilesLoaded(): boolean;
  triggerRepaint(): void;
  redraw?(): unknown;
}

/** A render event can contain placeholders. Only an idle, fully loaded frame is capturable. */
export function waitForMapFrame(map: MapFrameTarget, signal: AbortSignal, timeout = 60_000, immediate = false): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(false); return; }
    let finished = false;
    let redrawTimer: ReturnType<typeof setTimeout> | undefined;
    let sourceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (rendered: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(redrawTimer);
      clearTimeout(sourceTimer);
      map.off("idle", onIdle);
      map.off("error", onError);
      if (immediate && map.redraw) map.off("sourcedata", onSource);
      signal.removeEventListener("abort", onAbort);
      resolve(rendered);
    };
    const onIdle = () => { if (map.loaded() && map.isStyleLoaded() && map.areTilesLoaded()) finish(true); };
    const onError = () => finish(false);
    const onAbort = () => finish(false);
    const redraw = () => {
      clearTimeout(redrawTimer);
      try { map.redraw?.(); }
      catch { finish(false); }
      if (!finished) redrawTimer = setTimeout(redraw, 50);
    };
    const onSource = () => {
      if (finished || sourceTimer !== undefined) return;
      // Source events can be emitted inside redraw. Coalesce them outside that call.
      sourceTimer = setTimeout(() => { sourceTimer = undefined; redraw(); }, 0);
    };
    const timer = setTimeout(() => finish(false), timeout);
    map.on("idle", onIdle);
    map.on("error", onError);
    signal.addEventListener("abort", onAbort, {once: true});
    if (immediate && map.redraw) {
      map.on("sourcedata", onSource);
      redraw();
    }
    if (!finished) map.triggerRepaint();
  });
}
