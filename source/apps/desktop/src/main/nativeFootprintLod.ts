import { NativeBinarySession } from "./nativeBinarySession";
import { decodeFootprintPaths, footprintLodModes, type FootprintLodResult, type FootprintLodSamples, type FootprintLodView } from "../shared/footprintLod";

export class NativeFootprintLod {
  private readonly session: NativeBinarySession;
  private readonly count: number;
  private busy = false;

  constructor(executable: string, samples: FootprintLodSamples) {
    if (!(samples?.coordinates instanceof Float64Array) || !(samples.timestamps instanceof Float64Array) ||
        samples.timestamps.length > 2_000_000 || samples.coordinates.length !== 2 * samples.timestamps.length) {
      throw new Error("Invalid native footprint samples");
    }
    this.count = samples.timestamps.length;
    this.session = new NativeBinarySession(executable, "--footprint-lod");
    this.session.write(new Float64Array([2, this.count]));
    this.session.write(samples.coordinates);
    this.session.write(samples.timestamps);
  }

  async evaluate(view: FootprintLodView): Promise<FootprintLodResult> {
    if (this.busy) throw new Error("Native footprint calculation already running");
    const previous = footprintLodModes.indexOf(view?.previous);
    const query = [previous, view?.zoom, view?.latitude, view?.diameter, view?.west, view?.east, view?.south, view?.north, view?.nativePaths === true ? 1 : 0];
    if (previous < 0 || query.some(value => !Number.isFinite(value))) throw new Error("Invalid footprint viewport");
    this.busy = true;
    const timer = setTimeout(() => this.close(), 10_000).unref();
    try {
      this.session.write(new Float64Array(query));
      const header = await this.session.read(16);
      const lod = footprintLodModes[header.readDoubleLE(0)];
      const size = header.readDoubleLE(8);
      if (!lod || !Number.isSafeInteger(size) || size < 0 ||
          (lod === "line" ? size > (view.nativePaths === true ? 200_000 : 0)
            : size % 2 !== 0 || size > this.count * 2)) throw new Error("Invalid native footprint response");
      const payload = await this.session.read(size * 8);
      const values = new Float64Array(payload.buffer, payload.byteOffset, size);
      if (lod === "line") return view.nativePaths === true ? {lod, paths: decodeFootprintPaths(values)} : {lod};
      return {lod, coordinates: values};
    } finally {
      clearTimeout(timer);
      this.busy = false;
    }
  }

  close() {
    this.session.close();
  }
}
