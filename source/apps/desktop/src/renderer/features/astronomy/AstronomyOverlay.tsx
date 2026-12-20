import { useLayoutEffect, useRef } from "react";
import type { CustomLayerInterface, Map as MapLibreMap } from "maplibre-gl";
import { daylightDisplayZones, skyObjects, twilightBands, type AstronomyMapState } from "./astronomy";

import { renderAstronomyWaterMask, renderTwilightMask } from "../map/terrainTileClient";
import { setAstronomyWaterMaskEnabled } from "../map/water";
import { lightPollutionMeterGrid, lightPollutionSource, lightPollutionZoneCode, lightPollutionZoneGray, type LightPollutionMeter } from "./lightPollution";

const daylightLayerId = "astronomy-daylight";
const radians = Math.PI / 180;
export function sampleAstronomyViewport(map: MapLibreMap, width: number, height: number, includeMercator = false) {
  const step = Math.max(8, Math.ceil(Math.max(width, height) / 1024), Math.ceil(Math.sqrt(width * height / 190_000)));
  const columns = Math.ceil(width / step);
  const rows = Math.ceil(height / step);
  const dx = width / columns;
  const dy = height / rows;
  const stride = columns + 1;
  const vectors = new Float64Array(stride * (rows + 1) * 3);
  const mercator = includeMercator ? new Float64Array(stride * (rows + 1) * 2) : undefined;
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= columns; column++) {
      const { lng, lat } = map.unproject([column * dx, row * dy]);
      const longitude = lng * radians;
      const latitude = lat * radians;
      const index = (row * stride + column) * 3;
      vectors[index] = Math.cos(latitude) * Math.cos(longitude);
      vectors[index + 1] = Math.cos(latitude) * Math.sin(longitude);
      vectors[index + 2] = Math.sin(latitude);
      if (mercator) {
        const cell = (row * stride + column) * 2;
        const projectedLatitude = Math.max(-85.05112878, Math.min(85.05112878, lat)) * radians;
        mercator[cell] = (lng + 180) / 360;
        mercator[cell + 1] = (1 - Math.asinh(Math.tan(projectedLatitude)) / Math.PI) / 2;
      }
    }
  }
  return { columns, rows, dx, dy, vectors, mercator };
}

export const twilightThresholds = Float64Array.from(twilightBands.slice(0, -1), band => Math.sin(band.minAltitude * radians));

export function projectWaterRings(map: MapLibreMap, sources: ReadonlySet<string>) {
  const rings: Float64Array[] = [];
  const bounds = map.getBounds();
  for (const source of sources) {
    for (const { geometry } of map.querySourceFeatures(source, { sourceLayer: "water" })) {
      const polygons = geometry.type === "Polygon" ? [geometry.coordinates]
        : geometry.type === "MultiPolygon" ? geometry.coordinates : [];
      for (const polygon of polygons) {
        let west = Infinity;
        let east = -Infinity;
        for (const [longitude] of polygon[0] ?? []) {
          west = Math.min(west, longitude);
          east = Math.max(east, longitude);
        }
        for (let wrap = Math.ceil((bounds.getWest() - east) / 360); wrap <= Math.floor((bounds.getEast() - west) / 360); wrap++) {
          for (const ring of polygon) {
            if (ring.length < 3) continue;
            const projected = new Float64Array(ring.length * 2);
            ring.forEach(([longitude, latitude], index) => {
              const { x, y } = map.project([longitude + wrap * 360, latitude]);
              projected[index * 2] = x;
              projected[index * 2 + 1] = y;
            });
            rings.push(projected);
          }
        }
      }
    }
  }
  return rings;
}

function createDaylightLayer(map: MapLibreMap, getSun: () => AstronomyMapState["sun"], getExposure: () => number, meter: LightPollutionMeter): CustomLayerInterface {
  let program: WebGLProgram;
  let texture: WebGLTexture;
  let waterTexture: WebGLTexture;
  let daylightPass: WebGLUniformLocation | null;
  let waterGray: WebGLUniformLocation | null;
  let daylightGray: WebGLUniformLocation | null;
  let landGray: WebGLUniformLocation | null;
  let mask: { pixels: Uint8Array<ArrayBuffer>; width: number; height: number } | undefined;
  let maskChanged = false;
  let tracing = false;
  const controller = new AbortController();
  let waterMask: { pixels: Uint8Array<ArrayBuffer>; width: number; height: number } | undefined;
  let waterChanged = false;
  let waterPending = false;
  let waterRevision = 0;
  let requestedWaterRevision = -1;
  let twilightWeights: WebGLUniformLocation | null;
  const waterSources = () => new Set(map.getStyle().layers.flatMap(layer =>
    layer.type === "fill" && layer["source-layer"] === "water" ? [layer.source] : []
  ));
  let grid: ReturnType<typeof sampleAstronomyViewport> | null = null;
  let requestedSun: AstronomyMapState["sun"] | undefined;
  let cameraChanged = true;
  const invalidateCamera = () => { cameraChanged = true; waterRevision++; };
  const updateWater = (event: { sourceId?: string }) => {
    if (event.sourceId && waterSources().has(event.sourceId)) waterRevision++;
  };

  return {
    id: daylightLayerId,
    type: "custom",
    renderingMode: "2d",
    onAdd: (_, gl) => {
      const vertex = gl.createShader(gl.VERTEX_SHADER)!;
      gl.shaderSource(vertex, `#version 300 es
        out vec2 uv;
        void main() {
          uv = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
          gl_Position = vec4(uv * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
        }`);
      const fragment = gl.createShader(gl.FRAGMENT_SHADER)!;
      gl.shaderSource(fragment, `#version 300 es
        precision mediump float;
        uniform sampler2D mask;
        uniform sampler2D waterMask;
        uniform vec4 twilightWeights;
        uniform bool daylightPass;
        uniform float waterGray;
        uniform float landGray;
        uniform float daylightGray;
        in vec2 uv;
        out vec4 color;
        void main() {
          vec4 sampleColor = texture(mask, uv);
          if (daylightPass) {
            float water = texture(waterMask, uv).r * sampleColor.r;
            float land = sampleColor.r - water;
            color = vec4(vec3(landGray * land + waterGray * water), land + water);
          } else {
            float brightness = dot(sampleColor, twilightWeights);
            color = vec4(vec3(brightness), brightness / max(daylightGray, 0.001));
          }
        }`);
      gl.compileShader(vertex);
      gl.compileShader(fragment);
      program = gl.createProgram()!;
      gl.attachShader(program, vertex);
      gl.attachShader(program, fragment);
      gl.linkProgram(program);
      gl.deleteShader(vertex);
      gl.deleteShader(fragment);
      daylightPass = gl.getUniformLocation(program, "daylightPass");
      landGray = gl.getUniformLocation(program, "landGray");
      waterGray = gl.getUniformLocation(program, "waterGray");
      daylightGray = gl.getUniformLocation(program, "daylightGray");
      twilightWeights = gl.getUniformLocation(program, "twilightWeights");
      texture = gl.createTexture()!;
      waterTexture = gl.createTexture()!;
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "mask"), 0);
      gl.uniform1i(gl.getUniformLocation(program, "waterMask"), 1);
      for (const [unit, surface] of [texture, waterTexture].entries()) {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, surface);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      }
      gl.activeTexture(gl.TEXTURE0);
      cameraChanged = true;
      map.on("move", invalidateCamera);
      map.on("resize", invalidateCamera);
      map.on("sourcedata", updateWater);
    },
    render: gl => {
      const { clientWidth: width, clientHeight: height } = map.getContainer();
      if (!width || !height) return;
      const sun = getSun();
      const exposure = getExposure();
      gl.useProgram(program);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (!tracing && (cameraChanged || !grid || requestedSun !== sun)) {
        if (cameraChanged || !grid) grid = sampleAstronomyViewport(map, width, height);
        const sampled = grid;
        cameraChanged = false;
        requestedSun = sun;
        tracing = true;
        const scale = Math.min(1, 4096 / Math.max(width, height));
        const maskWidth = Math.max(1, Math.floor(width * scale));
        const maskHeight = Math.max(1, Math.floor(height * scale));
        void renderTwilightMask({
          kind: "twilight", columns: sampled.columns, rows: sampled.rows,
          width: maskWidth, height: maskHeight,
          vectors: sampled.vectors, sun: Float64Array.from(sun), thresholds: twilightThresholds
        }, controller.signal)
          .then(pixels => {
            if (controller.signal.aborted || cameraChanged || getSun() !== sun) return;
            mask = { pixels, width: maskWidth, height: maskHeight };
            maskChanged = true;
            map.getContainer().dataset.twilightReady = "true";
          }).catch(error => {
            if (!controller.signal.aborted) console.warn("昼夜轮廓计算失败", error);
          }).finally(() => {
            tracing = false;
            if (!controller.signal.aborted) map.triggerRepaint();
          });
      }
      if (!waterPending && requestedWaterRevision !== waterRevision) {
        const revision = waterRevision;
        requestedWaterRevision = revision;
        waterPending = true;
        const rings = projectWaterRings(map, waterSources());
        const scale = Math.min(1, 4096 / Math.max(width, height));
        const maskWidth = Math.max(1, Math.floor(width * scale));
        const maskHeight = Math.max(1, Math.floor(height * scale));
        void renderAstronomyWaterMask({
          kind: "astronomy-water", width: maskWidth, height: maskHeight,
          viewWidth: width, viewHeight: height, rings
        }, controller.signal)
          .then(pixels => {
            if (controller.signal.aborted || revision !== waterRevision) return;
            waterMask = { pixels, width: maskWidth, height: maskHeight };
            waterChanged = true;
            map.getContainer().dataset.astronomyWaterReady = "true";
          }).catch(error => {
            if (!controller.signal.aborted) console.warn("天文水域遮罩计算失败", error);
          }).finally(() => {
            waterPending = false;
            if (!controller.signal.aborted) map.triggerRepaint();
          });
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, waterTexture);
      if (waterMask && waterChanged) {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(gl.TEXTURE_2D, 0, WebGL2RenderingContext.R8, waterMask.width, waterMask.height, 0,
          WebGL2RenderingContext.RED, gl.UNSIGNED_BYTE, waterMask.pixels);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      }
      gl.activeTexture(gl.TEXTURE0);
      if (mask && maskChanged) {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, mask.width, mask.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, mask.pixels);
      }
      if (mask && (waterChanged || maskChanged)) {
        const { width: columns, height: rows } = lightPollutionMeterGrid;
        const pixels = new Uint8ClampedArray(rows * columns * 4);
        const bands = [
          lightPollutionZoneCode(daylightDisplayZones.land),
          ...twilightBands.slice(1, -1).map(band => lightPollutionZoneCode(band.zone)),
        ];
        const waterCode = lightPollutionZoneCode(daylightDisplayZones.water);
        for (let y = 0; y < rows; y++) {
          for (let x = 0; x < columns; x++) {
            const u = (x + .5) / columns;
            const v = (y + .5) / rows;
            const offset = (Math.floor(v * mask.height) * mask.width + Math.floor(u * mask.width)) * 4;
            const band = bands.findIndex((_, index) => mask!.pixels[offset + index] >= 128);
            const water = waterMask ? waterMask.pixels[Math.floor(v * waterMask.height) * waterMask.width + Math.floor(u * waterMask.width)] : 0;
            pixels[(y * columns + x) * 4] = band === 0 && water >= 128 ? waterCode : bands[band] ?? 0;
          }
        }
        meter.ambient = pixels;
        meter.refresh?.();
      }
      waterChanged = maskChanged = false;
      // Compare daylight with the pollution brightness already drawn underneath.
      gl.uniform1i(daylightPass, 0);
      const brightness = twilightBands.map(band => lightPollutionZoneGray(band.zone, exposure));
      gl.uniform4f(twilightWeights, brightness[0] - brightness[1], brightness[1] - brightness[2],
        brightness[2] - brightness[3], brightness[3] - brightness[4]);
      gl.uniform1f(daylightGray, brightness[0]);
      gl.blendEquation(WebGL2RenderingContext.MAX);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.blendEquation(gl.FUNC_ADD);
      // Daylight wins the max pass, then uses the same reduced grades as the exposure meter.
      gl.uniform1i(daylightPass, 1);
      gl.uniform1f(landGray, lightPollutionZoneGray(daylightDisplayZones.land, exposure));
      gl.uniform1f(waterGray, lightPollutionZoneGray(daylightDisplayZones.water, exposure));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    onRemove: (_, gl) => {
      controller.abort();
      delete map.getContainer().dataset.twilightReady;
      delete map.getContainer().dataset.astronomyWaterReady;
      map.off("move", invalidateCamera);
      map.off("resize", invalidateCamera);
      map.off("sourcedata", updateWater);
      delete meter.ambient;
      gl.deleteTexture(texture);
      gl.deleteTexture(waterTexture);
      gl.deleteProgram(program);
    },
  };
}

export function projectAstronomyDirections(map: MapLibreMap, state: AstronomyMapState, viewport: HTMLElement | null) {
  const { point, directions, events } = state;
  if (!point || !directions) return;
  const [longitude, latitude] = point;
  const wrappedLongitude = longitude + 360 * Math.round((map.getCenter().lng - longitude) / 360);
  const origin = map.project([wrappedLongitude, latitude]);
  const mapRect = map.getContainer().getBoundingClientRect();
  const visible = viewport?.getBoundingClientRect() ?? mapRect;
  const left = visible.left - mapRect.left;
  const right = visible.right - mapRect.left;
  const top = visible.top - mapRect.top;
  const bottom = visible.bottom - mapRect.top;
  if (origin.x < left || origin.x > right || origin.y < top || origin.y > bottom) return;

  // Project a short local tangent so compass rays follow the map's bearing and pitch.
  const step = Math.min(0.01, 2 ** -map.getZoom());
  const northStep = latitude > 84.9 ? -step : step;
  const north = map.project([wrappedLongitude, latitude + northStep]).sub(origin).mult(step / northStep);
  const east = map.project([wrappedLongitude + step / Math.cos(latitude * radians), latitude]).sub(origin);

  const rays: { x: number; y: number; color: string; opacity: number }[] = [];
  const ray = (azimuth: number, color: string, opacity: number) => {
    const angle = azimuth * radians;
    const dx = Math.sin(angle) * east.x + Math.cos(angle) * north.x;
    const dy = Math.sin(angle) * east.y + Math.cos(angle) * north.y;
    if (!(Math.hypot(dx, dy) > 0)) return;
    const xLimit = dx === 0 ? Infinity : ((dx > 0 ? right : left) - origin.x) / dx;
    const yLimit = dy === 0 ? Infinity : ((dy > 0 ? bottom : top) - origin.y) / dy;
    const limit = Math.min(xLimit, yLimit);
    if (Number.isFinite(limit)) rays.push({ x: origin.x + dx * limit, y: origin.y + dy * limit, color, opacity });
  };

  for (const { color, value } of events) {
    if (value) ray(value.azimuth, color, .82);
  }
  for (const { id, color } of skyObjects) ray(directions[id].azimuth, color, 1);
  return { origin, rays };
}

function drawDirections(context: CanvasRenderingContext2D, map: MapLibreMap, state: AstronomyMapState, viewport: HTMLElement | null) {
  const projected = projectAstronomyDirections(map, state, viewport);
  if (!projected) return;
  const { origin, rays } = projected;
  context.lineWidth = 1.5;
  for (const { x, y, color, opacity } of rays) {
    context.strokeStyle = color;
    context.globalAlpha = opacity;
    context.beginPath();
    context.moveTo(origin.x, origin.y);
    context.lineTo(x, y);
    context.stroke();
  }
  context.globalAlpha = 1;

  context.beginPath();
  context.arc(origin.x, origin.y, 4, 0, 2 * Math.PI);
  context.strokeStyle = "#121212";
  context.fillStyle = "#fff";
  context.fill();
  context.stroke();
}

export function AstronomyOverlay({ map, state, exposure, meter }: { map: MapLibreMap; state: AstronomyMapState; exposure: number; meter: LightPollutionMeter }) {
  const overlay = useRef<HTMLCanvasElement>(null);
  const latest = useRef(state);
  const latestExposure = useRef(exposure);
  const repaint = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const canvas = overlay.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const viewport = document.querySelector<HTMLElement>(".map-interaction-area");
    let frame = 0;

    const draw = () => {
      frame = 0;
      const { clientWidth: width, clientHeight: height } = map.getContainer();
      if (!width || !height) return;
      const pixelRatio = window.devicePixelRatio;
      const pixelWidth = Math.round(width * pixelRatio);
      const pixelHeight = Math.round(height * pixelRatio);
      if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
      if (canvas.height !== pixelHeight) canvas.height = pixelHeight;

      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
      context.clearRect(0, 0, width, height);
      drawDirections(context, map, latest.current, viewport);
    };

    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(draw);
    };
    const addDaylight = () => {
      if (!map.getLayer(lightPollutionSource) || map.getLayer(daylightLayerId)) return;
      const layers = map.getLayersOrder();
      map.addLayer(createDaylightLayer(map, () => latest.current.sun, () => latestExposure.current, meter),
        layers[layers.indexOf(lightPollutionSource) + 1]);
      setAstronomyWaterMaskEnabled(map, true);
    };
    map.on("styledata", addDaylight);
    addDaylight();
    repaint.current = schedule;
    schedule();
    const resizeObserver = new ResizeObserver(schedule);
    if (viewport) resizeObserver.observe(viewport);
    map.on("move", schedule);
    map.on("resize", schedule);
    return () => {
      repaint.current = null;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      map.off("move", schedule);
      map.off("resize", schedule);
      map.off("styledata", addDaylight);
      setAstronomyWaterMaskEnabled(map, false);
      if (!map.getStyle()) return;
      if (map.getLayer(daylightLayerId)) map.removeLayer(daylightLayerId);

    };
  }, [map, meter]);

  useLayoutEffect(() => {
    latest.current = state;
    latestExposure.current = exposure;
    repaint.current?.();
    map.triggerRepaint();
  }, [map, state, exposure]);

  return <canvas className="astronomy-map-overlay" ref={overlay} aria-hidden="true" />;
}
