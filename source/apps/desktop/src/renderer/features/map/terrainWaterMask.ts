import type { Map, MapSourceDataEvent } from "maplibre-gl";
import type { WaterShape } from "../../../shared/terrainTiles";

/** MapLibre owns the loaded vector tiles. Publish a read-only water geometry
 * snapshot for the native terrain sessions whenever that source changes. */
export class TerrainWaterShapes {
  private readonly sources: ReadonlySet<string>;
  private cached?: readonly WaterShape[];

  constructor(private readonly map: Map, signal: AbortSignal) {
    this.sources = new Set((map.getStyle().layers ?? []).flatMap(layer =>
      layer.type === "fill" && layer["source-layer"] === "water" ? [layer.source] : []));
    if (this.sources.size) {
      map.on("sourcedata", this.invalidateSource);
      map.on("moveend", this.invalidate);
      signal.addEventListener("abort", () => {
        map.off("sourcedata", this.invalidateSource);
        map.off("moveend", this.invalidate);
      }, {once: true});
    }
  }

  private invalidate = () => { this.cached = undefined; };
  private invalidateSource = (event: MapSourceDataEvent) => {
    if (this.sources.has(event.sourceId)) this.invalidate();
  };

  async current(signal: AbortSignal) {
    if (!this.sources.size) return;
    const ready = () => [...this.sources].every(source => !this.map.getSource(source) || this.map.isSourceLoaded(source));
    if (!ready()) {
      await new Promise<void>((resolve, reject) => {
        const clear = () => { this.map.off("sourcedata", check); signal.removeEventListener("abort", cancel); };
        const check = () => { if (ready()) { clear(); resolve(); } };
        const cancel = () => { clear(); reject(signal.reason); };
        this.map.on("sourcedata", check);
        signal.addEventListener("abort", cancel, {once: true});
        if (signal.aborted) cancel();
        else check();
      });
    }
    signal.throwIfAborted();
    if (this.cached) return this.cached;
    const shapes: WaterShape[] = [];
    for (const source of this.sources) {
      if (!this.map.getSource(source)) continue;
      for (const feature of this.map.querySourceFeatures(source, {sourceLayer: "water"})) {
        const geometry = feature.geometry;
        const ocean = feature.properties?.class === "ocean";
        if (geometry.type === "Polygon") shapes.push({ocean, rings: geometry.coordinates});
        if (geometry.type === "MultiPolygon") {
          for (const rings of geometry.coordinates) shapes.push({ocean, rings});
        }
      }
    }
    return this.cached = shapes;
  }
}
