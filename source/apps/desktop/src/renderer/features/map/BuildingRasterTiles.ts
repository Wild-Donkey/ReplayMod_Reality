import type { Map as GLMap } from "maplibre-gl";
import { BUILDING_HEIGHT_SCALE, BUILDING_MIN_ZOOM, BUILDING_OPACITY_STOPS } from "../../../shared/basemapStyle";
import { BUILDING_RASTER_SIZE, type BuildingFootprint, type BuildingRasterJob, type BuildingRasterReply, type BuildingTile } from "./buildingRasterData";

export const BUILDING_VECTOR_ZOOM = 14;
const MAX_RASTER_ZOOM = BUILDING_VECTOR_ZOOM - 1;
const CACHE_LIMIT = 96;
const TILES_PER_JOB = 4;

type VisibleTile = BuildingTile & {wrap: number};
type Resident = {revision: number; pixels: Uint8Array | null; texture?: WebGLTexture};

const key = ({z, x, y}: BuildingTile) => `${z}/${x}/${y}`;
const parent = ({z, x, y}: BuildingTile) => ({z: z - 1, x: x >> 1, y: y >> 1});

function createProgram(gl: WebGL2RenderingContext) {
  const vertex = gl.createShader(gl.VERTEX_SHADER)!;
  gl.shaderSource(vertex, `#version 300 es
    uniform mat4 matrix;
    uniform vec3 crop;
    out vec2 uv;
    void main() {
      vec2 corner = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
      uv = crop.xy + corner * crop.z;
      gl_Position = matrix * vec4(corner, 0., 1.);
    }`);
  const stops = BUILDING_OPACITY_STOPS.slice(1).map(([height, opacity], index) => {
    const [previousHeight, previousOpacity] = BUILDING_OPACITY_STOPS[index];
    return `if (height <= ${height}.0) return mix(${previousOpacity}, ${opacity}, (height - ${previousHeight}.0) / ${height - previousHeight}.0);`;
  }).join("\n");
  const fragment = gl.createShader(gl.FRAGMENT_SHADER)!;
  gl.shaderSource(fragment, `#version 300 es
    precision highp float;
    uniform sampler2D mask;
    in vec2 uv;
    out vec4 color;
    float shade(float height) {
      ${stops}
      return ${BUILDING_OPACITY_STOPS.at(-1)![1]};
    }
    float opacity(ivec2 pixel, ivec2 size) {
      vec3 sampleValue = texelFetch(mask, clamp(pixel, ivec2(0), size - 1), 0).rgb;
      float decimetres = dot(round(sampleValue.rg * 255.0), vec2(256.0, 1.0));
      return shade(decimetres * ${(BUILDING_HEIGHT_SCALE / 10).toFixed(2)}) * sampleValue.b;
    }
    void main() {
      ivec2 size = textureSize(mask, 0);
      vec2 pixel = uv * vec2(size) - 0.5;
      ivec2 base = ivec2(floor(pixel));
      vec2 weight = fract(pixel);
      // Filter the evaluated opacity. Interpolating packed height bytes would
      // change the numeric value where a high byte crosses a texel boundary.
      float a = mix(opacity(base, size), opacity(base + ivec2(1, 0), size), weight.x);
      float b = mix(opacity(base + ivec2(0, 1), size), opacity(base + ivec2(1, 1), size), weight.x);
      color = vec4(mix(a, b, weight.y));
    }`);
  gl.compileShader(vertex);
  gl.compileShader(fragment);
  const program = gl.createProgram()!;
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`建筑瓦片着色器初始化失败 (${message})`);
  }
  return program;
}

export class BuildingRasterTiles {
  private worker?: Worker;
  private pending = false;
  private deadline?: ReturnType<typeof setTimeout>;
  private disposed = false;
  failed = false;
  private revision = 0;
  private sentRevision = -1;
  private features: readonly BuildingFootprint[] = [];
  private view: VisibleTile[] = [];
  private wanted = new Map<string, BuildingTile>();
  private readonly cache = new Map<string, Resident>();
  private readonly released: WebGLTexture[] = [];
  private readonly waiters = new Set<() => void>();
  private gl?: WebGL2RenderingContext;
  private program?: WebGLProgram;
  private matrixLocation: WebGLUniformLocation | null = null;
  private cropLocation: WebGLUniformLocation | null = null;
  private readonly local = new Float32Array(16);

  constructor(private readonly map: GLMap, private readonly changed: () => void) {}

  attach(gl: WebGL2RenderingContext) {
    this.detach();
    this.gl = gl;
    try {
      this.program = createProgram(gl);
      this.matrixLocation = gl.getUniformLocation(this.program, "matrix");
      this.cropLocation = gl.getUniformLocation(this.program, "crop");
    } catch (error) { this.fail(error); }
  }

  setFeatures(features: readonly BuildingFootprint[]) {
    this.features = features;
    this.revision++;
    if (!features.length) {
      for (const tile of this.cache.values()) this.release(tile);
      this.cache.clear();
      this.updated();
    }
    this.schedule();
  }

  updateView(active: boolean) {
    const view = active && !this.failed ? this.map.coveringTiles({tileSize: 512, minzoom: BUILDING_MIN_ZOOM, maxzoom: MAX_RASTER_ZOOM})
      .map(({canonical, wrap}) => ({z: canonical.z, x: canonical.x, y: canonical.y, wrap})) : [];
    if (view.length === this.view.length && view.every((tile, index) => {
      const previous = this.view[index];
      return tile.x === previous.x && tile.y === previous.y && tile.z === previous.z && tile.wrap === previous.wrap;
    })) return;
    this.view = view;
    // Keep lower-resolution parents available for view changes. Exact tiles
    // are inserted first, so prefetch cannot delay the view readiness barrier.
    this.wanted = new Map(this.view.map(tile => [key(tile), tile] as const));
    for (const tile of this.view) {
      let ancestor: BuildingTile = tile;
      while (ancestor.z > BUILDING_MIN_ZOOM) {
        ancestor = parent(ancestor);
        this.wanted.set(key(ancestor), ancestor);
      }
    }
    this.evict();
    this.schedule();
    this.notifyWaiters();
  }

  coversView() {
    return !this.features.length || this.view.every(tile => this.findReadyTile(tile));
  }

  private findReadyTile(tile: BuildingTile) {
    let source = tile;
    let id = key(source), ready = this.cache.get(id);
    while (!ready && source.z > BUILDING_MIN_ZOOM) {
      source = parent(source);
      id = key(source);
      ready = this.cache.get(id);
    }
    return ready ? {source, id, ready} : undefined;
  }

  async waitForView(signal: AbortSignal) {
    if (signal.aborted) return false;
    return new Promise<boolean>(resolve => {
      const check = () => {
        if (!signal.aborted && !this.failed && !this.disposed && this.features.length &&
            this.view.some(tile => this.cache.get(key(tile))?.revision !== this.revision)) return;
        signal.removeEventListener("abort", check);
        this.waiters.delete(check);
        resolve(!signal.aborted && !this.disposed);
      };
      this.waiters.add(check);
      signal.addEventListener("abort", check, {once: true});
      check();
    });
  }

  private schedule() {
    if (this.pending || this.failed || this.disposed || !this.features.length || !this.view.length) return;
    const tiles: BuildingTile[] = [];
    for (const [id, tile] of this.wanted) {
      if (this.cache.get(id)?.revision === this.revision) continue;
      tiles.push(tile);
      if (tiles.length === TILES_PER_JOB) break;
    }
    if (!tiles.length) return;
    try {
      const worker = this.worker ??= new Worker(new URL("./buildingRasterWorker.ts", import.meta.url), {type: "module"});
      worker.onmessage = this.receive;
      worker.onerror = event => this.fail(event.message);
      worker.onmessageerror = event => this.fail(event);
      worker.postMessage({
        revision: this.revision, tiles,
        features: this.sentRevision === this.revision ? undefined : this.features,
      } satisfies BuildingRasterJob);
      this.pending = true;
      this.sentRevision = this.revision;
      this.deadline = setTimeout(() => this.fail(new Error("建筑瓦片计算超时")), 15_000);
    } catch (error) { this.fail(error); }
  }

  private receive = ({data}: MessageEvent<BuildingRasterReply>) => {
    this.pending = false;
    clearTimeout(this.deadline);
    if (this.disposed || this.failed) return;
    if (data.revision === this.revision) {
      for (const {tile, pixels} of data.tiles) {
        const id = key(tile);
        const old = this.cache.get(id);
        if (old) this.release(old);
        this.cache.delete(id);
        this.cache.set(id, {revision: data.revision, pixels});
      }
      this.evict();
      this.updated();
    }
    this.schedule();
  };

  private updated() {
    this.changed();
    this.map.triggerRepaint();
    this.notifyWaiters();
  }

  private notifyWaiters() {
    for (const check of this.waiters) check();
  }

  private fail(error: unknown) {
    if (this.failed || this.disposed) return;
    this.failed = true;
    clearTimeout(this.deadline);
    this.worker?.terminate();
    this.worker = undefined;
    console.warn("建筑位图瓦片不可用，保留矢量建筑", error);
    this.updated();
  }

  private release(tile: Resident) {
    if (tile.texture) this.released.push(tile.texture);
  }

  private evict() {
    const limit = Math.max(CACHE_LIMIT, this.wanted.size);
    for (const [id, tile] of this.cache) {
      if (this.cache.size <= limit) break;
      if (this.wanted.has(id)) continue;
      this.release(tile);
      this.cache.delete(id);
    }
  }

  flushReleased() {
    if (!this.released.length) return;
    for (const texture of this.released.splice(0)) this.gl?.deleteTexture(texture);
  }

  render(matrix: ArrayLike<number>) {
    const gl = this.gl;
    if (!gl || !this.program || this.failed) return;
    gl.useProgram(this.program);
    gl.activeTexture(gl.TEXTURE0);
    for (const tile of this.view) {
      const match = this.findReadyTile(tile);
      if (!match) continue;
      const {source, id, ready} = match;
      this.cache.delete(id);
      this.cache.set(id, ready);
      if (!ready.pixels) continue;
      if (!ready.texture) {
        ready.texture = gl.createTexture() ?? undefined;
        if (!ready.texture) continue;
        gl.bindTexture(gl.TEXTURE_2D, ready.texture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, BUILDING_RASTER_SIZE, BUILDING_RASTER_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE, ready.pixels);
      } else gl.bindTexture(gl.TEXTURE_2D, ready.texture);

      const scale = 2 ** -tile.z;
      const x = tile.x * scale + tile.wrap, y = tile.y * scale;
      for (let row = 0; row < 4; row++) {
        this.local[row] = matrix[row] * scale;
        this.local[4 + row] = matrix[4 + row] * scale;
        this.local[8 + row] = matrix[8 + row];
        this.local[12 + row] = matrix[row] * x + matrix[4 + row] * y + matrix[12 + row];
      }
      const fraction = 2 ** (source.z - tile.z);
      gl.uniformMatrix4fv(this.matrixLocation, false, this.local);
      gl.uniform3f(this.cropLocation, tile.x * fraction - source.x, tile.y * fraction - source.y, fraction);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  detach() {
    this.flushReleased();
    for (const tile of this.cache.values()) {
      if (tile.texture) this.gl?.deleteTexture(tile.texture);
      tile.texture = undefined;
    }
    if (this.program) this.gl?.deleteProgram(this.program);
    this.program = undefined;
    this.gl = undefined;
  }

  dispose() {
    this.disposed = true;
    clearTimeout(this.deadline);
    this.worker?.terminate();
    this.worker = undefined;
    this.detach();
    this.cache.clear();
    this.notifyWaiters();
  }
}
