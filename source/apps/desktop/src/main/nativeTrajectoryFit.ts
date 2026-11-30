import type { MotionPoint } from "../../../../packages/media/src/gps-motion";
import type { OrientationSample } from "../../../../packages/media/src/types";
import type { PackedMotionGpsResult } from "../shared/motionGpsWire";
import { runNativeBinaryJob, type NativeJobProgress } from "./nativeBinaryJob";

const CONTEXT_SECONDS = 4;
const HEADER_BYTES = 8 * 8;
const ROW_BYTES = 5 * 8;

const wrapRadians = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle));

/**
 * Convert the camera's absolute quaternion yaw to a geographic heading.  The
 * one-time sign/mounting calibration uses the fitted course, but every emitted
 * value is the nearest real attitude sample: attitude is never interpolated.
 */
function attitudeHeadings(pointData: Float64Array, pointCount: number,
    attitude: readonly {time:number; yaw:number}[], start: number) {
  const headings = new Float64Array(pointData.length / 5); headings.fill(Number.NaN);
  if (attitude.length < 2 || pointCount < 2) return headings;
  const nearest = (time: number) => {
    let low = 0, high = attitude.length;
    while (low < high) { const middle = (low + high) >>> 1; if (attitude[middle].time < time) low = middle + 1; else high = middle; }
    const right = Math.min(low, attitude.length - 1), left = Math.max(0, right - 1);
    const index = Math.abs(attitude[left].time - time) <= Math.abs(attitude[right].time - time) ? left : right;
    return Math.abs(attitude[index].time - time) <= .25 ? attitude[index].yaw : null;
  };
  const sums = [{x:0,y:0,weight:0},{x:0,y:0,weight:0}];
  for (let index = 1; index < pointCount - 1; index++) {
    const previous = (index - 1) * 5, current = index * 5, next = (index + 1) * 5;
    const dt = pointData[next] - pointData[previous];
    const latitude = pointData[current + 2] * Math.PI / 180;
    const east = wrapRadians((pointData[next + 1] - pointData[previous + 1]) * Math.PI / 180) * 6_371_000 * Math.cos(latitude);
    const north = (pointData[next + 2] - pointData[previous + 2]) * Math.PI / 180 * 6_371_000;
    const speed = Math.hypot(east, north) / Math.max(dt, .001);
    const yaw = nearest(pointData[current] - start);
    if (yaw === null || speed < .75) continue;
    const course = Math.atan2(east, north), weight = Math.min(speed, 20) * dt;
    for (let signIndex = 0; signIndex < 2; signIndex++) {
      const sign = signIndex ? 1 : -1, offset = course - sign * yaw;
      sums[signIndex].x += Math.cos(offset) * weight; sums[signIndex].y += Math.sin(offset) * weight; sums[signIndex].weight += weight;
    }
  }
  const agreement = sums.map(sum => Math.hypot(sum.x, sum.y) / Math.max(sum.weight, 1e-9));
  const signIndex = agreement[1] > agreement[0] + .03 ? 1 : 0;
  if (agreement[signIndex] < .65) return headings;
  const sign = signIndex ? 1 : -1, offset = Math.atan2(sums[signIndex].y, sums[signIndex].x);
  for (let index = 0; index < headings.length; index++) {
    const yaw = nearest(pointData[index * 5] - start);
    if (yaw !== null) headings[index] = (wrapRadians(sign * yaw + offset) * 180 / Math.PI + 360) % 360;
  }
  return headings;
}

export function normalizeTrajectorySampleRate(rate = 10) {
  return Number.isFinite(rate) ? Math.max(1, Math.min(60, Math.round(rate))) : 10;
}

export async function fitNativeTrajectory(executable: string, samples: readonly OrientationSample[],
    points: readonly MotionPoint[], start: number, end: number, sampleRateHz: number | undefined, signal?: AbortSignal,
    onProgress?: (progress: NativeJobProgress) => void): Promise<PackedMotionGpsResult> {
  signal?.throwIfAborted();
  const fixes = points.filter(point => Number.isFinite(point.timeSeconds) && Number.isFinite(point.latitude) &&
    Number.isFinite(point.longitude) && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180)
    .sort((a, b) => a.timeSeconds - b.timeSeconds)
    .filter((point, index, sorted) => index === 0 || point.timeSeconds > sorted[index - 1].timeSeconds);
  if (!fixes.length || !Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new Error("GPS 与视频时间不重叠，请先完成时间对齐。");
  }
  const duration = end - start;
  if ((duration + 2 * CONTEXT_SECONDS) * 10 > 500_000) throw new Error("轨迹处理范围过大，请缩短视频片段。");
  const rate = normalizeTrajectorySampleRate(sampleRateHz);
  const attitude = samples.flatMap(sample => {
    const [w, x, y, z] = sample.quaternion;
    const length = Math.hypot(w, x, y, z);
    if (!(length > 1e-8) || !Number.isFinite(length) || !Number.isFinite(sample.timeSeconds)) return [];
    return [{ time: sample.timeSeconds, yaw: Math.atan2(2 * (w*z + x*y), length**2 - 2*(y*y + z*z)) }];
  }).sort((a, b) => a.time - b.time);
  const input = Buffer.allocUnsafe(5 * 8 + fixes.length * ROW_BYTES + attitude.length * 16);
  let offset = 0;
  const number = (value: number) => { offset = input.writeDoubleLE(value, offset); };
  for (const value of [2, start, end, rate, fixes.length]) number(value);
  for (const point of fixes) {
    number(point.timeSeconds);
    number(point.longitude);
    number(point.latitude);
    number(point.altitude ?? 0);
    number(point.altitude === undefined ? 0 : 1);
  }
  for (const sample of attitude) {
    number(sample.time);
    number(sample.yaw);
  }

  const pointCount = Math.ceil(duration * rate) + 1;
  const beforeCount = CONTEXT_SECONDS * rate;
  const count = pointCount + 2 * beforeCount;
  const outputBytes = HEADER_BYTES + ROW_BYTES * count;
  const output = await runNativeBinaryJob(executable, "--fit-trajectory", input, {
    exactBytes: outputBytes, maxBytes: outputBytes, signal, onProgress,
  });
  if (output.readDoubleLE(0) !== 2 || output.readDoubleLE(8) !== pointCount ||
      output.readDoubleLE(16) !== count - pointCount) throw new Error("Invalid native trajectory header");
  const fittedWindows = output.readDoubleLE(24), attitudeConstraints = output.readDoubleLE(32);
  const correctedPoints = output.readDoubleLE(40), smoothedIntervals = output.readDoubleLE(48), bridgedIntervals = output.readDoubleLE(56);
  if (fittedWindows < 1 || [fittedWindows, attitudeConstraints, correctedPoints, smoothedIntervals, bridgedIntervals]
    .some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error("Invalid native trajectory diagnostics");
  const pointData = new Float64Array(count * 5);
  const altitudePresent = new Uint8Array(Math.ceil(count / 8));
  for (let row = 0; row < count; ++row) {
    const index = row < beforeCount ? pointCount + row : row < beforeCount + pointCount ? row - beforeCount : row;
    const offset = HEADER_BYTES + ROW_BYTES * row;
    for (let axis = 0; axis < 4; ++axis) pointData[index * 5 + axis] = output.readDoubleLE(offset + axis * 8);
    if (output.readDoubleLE(offset + 32) === 1) altitudePresent[index >>> 3] |= 1 << (index & 7);
  }
  const headings = attitudeHeadings(pointData, pointCount, attitude, start);
  for (let index = 0; index < count; index++) pointData[index * 5 + 4] = headings[index];
  return { videoStartSeconds: start, videoEndSeconds: end,
    pointCount, pointData, altitudePresent, fittedWindows, attitudeConstraints, correctedPoints,
    smoothedIntervals, bridgedIntervals, curvedIntervals: 0,
    reason: attitudeConstraints ? "使用 DJI 姿态约束轨迹方向。" : "使用 GPS 和运动平滑约束拟合轨迹。" };
}
