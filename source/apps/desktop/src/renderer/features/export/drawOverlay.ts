import {drawCircularMinimap} from "./CircularMinimap";
import type {TrailPoint} from "./MinimapTrail";

const overlayClock = new Intl.DateTimeFormat("zh-CN", {
  hour: "numeric", minute: "numeric", second: "numeric", hour12: false,
});
let lastClockSecond = NaN;
let lastClockText = "";
const statsSurfaces = new WeakMap<CanvasRenderingContext2D, {
  canvas: HTMLCanvasElement; width: number; height: number; texts?: string[];
}>();

function drawStats(context: CanvasRenderingContext2D, settings: OverlayAppearance, texts: string[], rowOffset: number) {
  // The strip begins before the first label and above the text shadows.
  const scaleX = settings.width / 1920, scaleY = settings.height / 1080;
  const left = Math.floor(480 * scaleX), top = Math.floor(860 * scaleY);
  const width = settings.width - left, height = settings.height - top;
  let surface = statsSurfaces.get(context);
  if (!surface) {
    surface = {canvas: document.createElement("canvas"), width: 0, height: 0};
    statsSurfaces.set(context, surface);
  }
  const {canvas} = surface;
  if (surface.width !== settings.width || surface.height !== settings.height) {
    surface.width = settings.width;
    surface.height = settings.height;
    canvas.width = width;
    canvas.height = height;
    surface.texts = undefined;
  }
  if (!surface.texts || texts.some((text, index) => text !== surface.texts![index])) {
    const glyphs = canvas.getContext("2d")!;
    glyphs.resetTransform();
    glyphs.clearRect(0, 0, width, height);
    glyphs.setTransform(scaleX, 0, 0, scaleY, -left, -top);
    glyphs.shadowColor = "rgba(0,0,0,.9)";
    glyphs.shadowBlur = 8;
    ["时间", "速度", "海拔", "坡度"].forEach((label, index) => {
      const x = 524 + index * 260;
      glyphs.fillStyle = "rgba(255,255,255,.65)";
      glyphs.font = "24px sans-serif";
      glyphs.fillText(label, x, 920);
      glyphs.fillStyle = "white";
      glyphs.font = "600 50px sans-serif";
      glyphs.fillText(texts[index], x, 985);
    });
    surface.texts = texts;
  }
  context.save();
  context.resetTransform();
  context.drawImage(canvas, left, top + rowOffset);
  context.restore();
  context.shadowColor = "rgba(0,0,0,.9)";
  context.shadowBlur = 8;
}

export interface OverlayAppearance {
  width: number;
  height: number;
  top?: number;
  showStats: boolean;
  showMap: boolean;
  nativeDecorations?: boolean;
  nativeCompass?: boolean;
}

export interface OverlayValue {
  longitude: number;
  latitude: number;
  speed: number;
  altitude: number;
  grade: number;
  bearing: number;
  course: number;
}

export const drawOverlay = (
  context: CanvasRenderingContext2D,
  covered: boolean,
  timestamp: number,
  settings: OverlayAppearance,
  navigationCanvas: HTMLCanvasElement | null,
  value: OverlayValue,
  annotationCanvas: HTMLCanvasElement | null = null,
  trail?: readonly TrailPoint[],
  row = 0,
) => {
  const height = settings.height - (settings.top ?? 0);
  const y = height * row;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, y, context.canvas.width, height);
  if (!covered) return;
  context.save();
  context.beginPath();
  context.rect(0, y, context.canvas.width, height);
  context.clip();
  context.setTransform(settings.width / 1920, 0, 0, settings.height / 1080, 0, y - (settings.top ?? 0));
  if (settings.showStats && !settings.nativeDecorations) {
    const second = Math.floor(Math.trunc(timestamp) / 1000);
    if (second !== lastClockSecond) {
      const date = new Date(timestamp);
      lastClockText = Number.isFinite(date.valueOf()) ? overlayClock.format(date) : date.toString();
      lastClockSecond = second;
    }
    drawStats(context, settings, [lastClockText, `${value.speed.toFixed(1)} km/h`,
      Number.isFinite(value.altitude) ? `${value.altitude.toFixed(0)} m` : "—",
      Number.isFinite(value.grade) ? `${value.grade.toFixed(1)} %` : "—"], y - (settings.top ?? 0));
  }

  if (settings.showMap) drawCircularMinimap(context, navigationCanvas, annotationCanvas, value.bearing, value.course, trail,
    !settings.nativeDecorations && !settings.nativeCompass);
  context.restore();
};
