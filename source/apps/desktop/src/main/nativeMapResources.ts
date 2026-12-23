import {NativeBinarySession} from "./nativeBinarySession";

const dataLimit = 32 * 1024 * 1024;
const urlLimit = 64 * 1024;
const enum Request {Load, Cancel, OpenCache, SetLimit, Airports, AirportName}
const enum Reply {Bytes, Error, Timing}
type Pending = {resolve: (bytes: Uint8Array) => void; reject: (error: unknown) => void; dispose: () => void};

/** Sends resource requests and the cache configuration to the native service. */
export class NativeMapResources {
  private stream?: NativeBinarySession;
  private readonly closing = new Set<NativeBinarySession>();
  private nextId = 0;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly executable: string, private readonly cachePath: string, private limit: number) {}

  async load(rawUrl: string, signal?: AbortSignal) {
    return this.request(Request.Load, 0, new URL(rawUrl).href, signal);
  }

  async airports(force = false) {
    const payload = await this.request(Request.Airports, Number(force));
    if (payload.byteLength <= 8) throw new Error("无效的机场数据");
    const time = new DataView(payload.buffer, payload.byteOffset, 8).getFloat64(0, true);
    return {data: new TextDecoder().decode(payload.subarray(8)), updatedAt: new Date(time).toISOString()};
  }

  async airportName(icao: string) {
    const payload = await this.request(Request.AirportName, 0, icao);
    return payload.byteLength ? new TextDecoder().decode(payload) : null;
  }

  private async request(command: Request, argument: number, input = "", signal?: AbortSignal): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const payload = Buffer.from(input);
    if (payload.length > urlLimit) throw new Error("地图资源请求过长");
    const stream = this.stream ?? new NativeBinarySession(this.executable, "--map-resources");
    if (!this.stream) {
      this.stream = stream;
      void this.read(stream);
      const filename = Buffer.from(this.cachePath);
      stream.write(Float64Array.of(++this.nextId, Request.OpenCache, this.limit, filename.length));
      stream.write(filename);
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const dispose = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const cancel = (error: unknown) => {
        if (!this.pending.delete(id)) return;
        dispose();
        if (this.stream === stream) stream.write(Float64Array.of(id, Request.Cancel, 0, 0));
        reject(error);
      };
      const abort = () => cancel(signal?.reason);
      const timer = setTimeout(() => cancel(new Error("地图资源请求超时")), 60_000).unref();
      this.pending.set(id, {resolve, reject, dispose});
      signal?.addEventListener("abort", abort, {once: true});
      try {
        stream.write(Float64Array.of(id, command, argument, payload.length));
        if (payload.length) stream.write(payload);
      } catch (error) { this.fail(stream, error); }
    });
  }

  setLimit(bytes: number) {
    this.limit = bytes;
    this.stream?.write(Float64Array.of(++this.nextId, Request.SetLimit, bytes, 0));
  }

  async close() {
    const stream = this.stream;
    if (!stream) return;
    this.closing.add(stream);
    this.stream = undefined;
    this.rejectAll(new Error("原生地图资源服务已关闭"));
    try { await stream.end(); } finally { this.closing.delete(stream); }
  }

  private async read(stream: NativeBinarySession) {
    try {
      while (this.stream === stream || this.closing.has(stream)) {
        const header = await stream.read(24);
        const id = header.readDoubleLE(0), status = header.readDoubleLE(8), size = header.readDoubleLE(16);
        if (!Number.isSafeInteger(id) || id < 1 || !Number.isInteger(status) || status < Reply.Bytes || status > Reply.Timing ||
          !Number.isSafeInteger(size) || size < 0 || size > dataLimit + 8) {
          throw new Error("无效的原生地图资源响应");
        }
        const payload = await stream.read(size);
        if (this.stream !== stream) continue;
        if (status === Reply.Timing) {
          const [resource, queue, wait, elapsed, headers, code, outcome] = payload.toString("utf8").split("\t");
          const headersMs = Number(headers) >= 0 ? Number(headers) : undefined;
          console.info("[map-download]", JSON.stringify({resource, queue, queueMs: Number(wait), totalMs: Number(elapsed),
            headersMs, bodyMs: headersMs === undefined ? undefined : Math.max(0, Number(elapsed) - Number(wait) - headersMs),
            status: Number(code) || undefined, outcome}));
        } else {
          const pending = this.pending.get(id);
          if (!pending) continue;
          this.pending.delete(id);
          pending.dispose();
          if (status === Reply.Bytes) pending.resolve(payload);
          else pending.reject(new Error(payload.toString("utf8")));
        }
      }
    } catch (error) { this.fail(stream, error); }
  }

  private fail(stream: NativeBinarySession, error: unknown) {
    if (this.stream !== stream) return;
    this.stream = undefined;
    stream.close();
    this.rejectAll(error);
  }

  private rejectAll(error: unknown) {
    for (const {reject, dispose} of this.pending.values()) {
      dispose();
      reject(error);
    }
    this.pending.clear();
  }
}
