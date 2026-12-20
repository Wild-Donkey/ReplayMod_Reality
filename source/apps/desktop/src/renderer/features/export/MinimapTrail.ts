import {FOOTPRINT_RGB} from "../../render-engine/FootprintColor";
import {clipTrail, type TrailPoint} from "../../shared/geography";
export type {TrailPoint} from "../../shared/geography";
export {MINIMAP_TRAIL_MILLISECONDS} from "../../shared/geography";
export {FOOTPRINT_CSS_COLOR as MINIMAP_TRAJECTORY_COLOR} from "../../render-engine/FootprintColor";

/** Clip each segment to the visible circle before measuring its time range. */
export function visibleTrail(points: readonly TrailPoint[], size: number) {
  const segments = clipTrail(points, size);
  const oldest=segments.reduce((time,[a])=>Math.min(time,a.time),Infinity);
  const newest=segments.reduce((time,[,b])=>Math.max(time,b.time),-Infinity);
  return {segments,oldest,newest};
}

export function drawMinimapTrail(context: CanvasRenderingContext2D, points: readonly TrailPoint[], size: number) {
  const {segments,oldest,newest}=visibleTrail(points,size);
  const alpha=(time:number)=>newest>oldest?Math.max(0,Math.min(1,(time-oldest)/(newest-oldest))):1;
  context.save();
  context.lineWidth=5;context.lineCap="round";context.lineJoin="round";
  // Short gradients preserve time-based fading even when speed varies.
  for(const [a,b] of segments) {
    if(a.x===b.x&&a.y===b.y)continue;
    const gradient=context.createLinearGradient(a.x,a.y,b.x,b.y);
    gradient.addColorStop(0,`rgba(${FOOTPRINT_RGB.join(",")},${alpha(a.time)})`);
    gradient.addColorStop(1,`rgba(${FOOTPRINT_RGB.join(",")},${alpha(b.time)})`);
    context.strokeStyle=gradient;
    context.beginPath();context.moveTo(a.x,a.y);context.lineTo(b.x,b.y);context.stroke();
  }
  context.restore();
}
