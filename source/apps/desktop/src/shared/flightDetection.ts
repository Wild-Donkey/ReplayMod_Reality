import type { MapCoordinate } from "../../../../packages/data/src";

/**
 * 飞行点识别（与渲染、网络无关的纯逻辑）。
 *
 * 规则：打点（GPS）海拔比 DEM 地面海拔高出阈值（默认 100 m）即判定为
 * “飞起来”。建筑高度有意忽略——100 m 阈值远高于常规建筑，地面只取
 * 地形裸地高程。GPS 海拔或地面高程缺失（NaN）时该点不可判定，既不算
 * 飞行也不算地面，避免被误筛掉。
 */
export const DEFAULT_FLIGHT_THRESHOLD_METERS = 100;

/**
 * 相邻飞行点间隔不超过该时间（30 分钟）即归入同一趟飞行。巡航阶段手机
 * GPS 经常长时间无点（实测同一次航班可中断约 29 分钟），而两次航班之间
 * 至少以小时计，因此按时间间隙把飞行点聚类成一趟趟独立飞行，而不是把
 * 连续点串直接当航班。
 */
export const DEFAULT_TRIP_BRIDGE_GAP_MS = 30 * 60 * 1000;
export const DEFAULT_CRUISE_BRIDGE_GAP_MS = 90 * 60 * 1000;

export interface FlightSample {
  /** 时间线索引，与 PointDataset.timeline* 数组对齐。 */
  readonly index: number;
  readonly coordinate: MapCoordinate;
  readonly timestamp: number;
  /** 打点（GPS）海拔，NaN 表示原始数据缺失。 */
  readonly altitude: number;
  /** DEM 地面海拔，NaN 表示采样缺失。 */
  readonly groundElevation: number;
  /** altitude - groundElevation，任一缺失时为 NaN。 */
  readonly heightAboveGround: number;
  /** 两侧海拔均有效、可以判定。 */
  readonly resolvable: boolean;
  /** 可判定且离地高度严格大于阈值。 */
  readonly flying: boolean;
}

export interface FlightSegment {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startTime: number;
  readonly endTime: number;
  readonly pointCount: number;
  readonly maxHeightAboveGround: number;
}

/**
 * 一趟独立飞行：飞行点按时间间隙聚类的结果（允许中间穿插不可判定点或
 * 短暂的低空点，如起飞爬升、进近下降穿过 100 m 阈值或巡航中 GPS 断档）。
 * 起止索引为该趟首、末飞行点，中间桥接进来的非飞行点不计入点数。
 */
export interface FlightTrip {
  readonly startIndex: number;
  readonly endIndex: number;
  readonly startTime: number;
  readonly endTime: number;
  readonly flyingPointCount: number;
  /** 趟内飞行点的最大离地高度，用于区分真实巡航与地形/高架低空噪声。 */
  readonly maxHeightAboveGround: number;
  /** 趟内飞行点高度的 90 分位，避免单点 GPS 尖峰决定结果。 */
  readonly p90HeightAboveGround: number;
  /** 兼容旧缓存的高空点统计；仅供展示/诊断，不参与成航或分段判定。 */
  readonly cruisePointCount: number;
  /** 首末飞行点之间的大圆位移。 */
  readonly displacementKm: number;
  /** 相邻飞行点运动可能为真实航空运动的比例。 */
  readonly motionConsistency: number;
}

export interface FlightAnchor {
  readonly timestamp: number;
  readonly coordinate: MapCoordinate;
}

export interface FlightLeg {
  readonly before: FlightAnchor;
  readonly after: FlightAnchor;
  readonly distanceKm: number;
}

interface FlightCounts {
  readonly thresholdMeters: number;
  readonly totalCount: number;
  readonly resolvableCount: number;
  readonly flyingCount: number;
  /** 所有可判定点中的最大离地高度，没有可判定点时为 NaN。 */
  readonly peakHeightAboveGround: number;
}

export interface FlightDetectionResult extends FlightCounts {
  /** 与时间线逐点对齐的识别结果。 */
  readonly samples: readonly FlightSample[];
  readonly flyingIndexes: readonly number[];
  /** 连续飞行点合并出的原始区段，孤立高点也单独成段（未做时间桥接）。 */
  readonly segments: readonly FlightSegment[];
  /** 飞行点按时间间隙聚类出的一趟趟独立飞行（桥接巡航断档）。 */
  readonly trips: readonly FlightTrip[];
}

export interface FlightSummary extends FlightCounts {
  readonly trips: readonly (FlightTrip & {readonly leg: FlightLeg})[];
  readonly untrackedLegs: readonly FlightLeg[];
}

export const EMPTY_FLIGHT_SUMMARY: FlightSummary = {
  thresholdMeters: DEFAULT_FLIGHT_THRESHOLD_METERS, totalCount: 0, resolvableCount: 0, flyingCount: 0,
  peakHeightAboveGround: NaN, trips: [], untrackedLegs: [],
};

const HEADER_BYTES = 6 * 8;
const SAMPLE_BYTES = 2 * 8;
const SEGMENT_BYTES = 6 * 8;
const TRIP_BYTES = 10 * 8;

export function unpackFlightDetection(output: Uint8Array, coordinates: Float64Array, times: Float64Array,
    altitudes: Float64Array, ground: Float64Array | undefined, threshold: number): FlightDetectionResult {
  const frame = new DataView(output.buffer, output.byteOffset, output.byteLength);
  const count = times.length;
  if (output.byteLength < HEADER_BYTES || frame.getFloat64(0, true) !== 1 || frame.getFloat64(8, true) !== count) {
    throw new Error("Invalid native flight detection header");
  }
  const resolvableCount = frame.getFloat64(16, true), peakHeightAboveGround = frame.getFloat64(24, true);
  const segmentCount = frame.getFloat64(32, true), tripCount = frame.getFloat64(40, true);
  if (![resolvableCount, segmentCount, tripCount].every(value => Number.isSafeInteger(value) && value >= 0 && value <= count) ||
      output.byteLength !== HEADER_BYTES + count * SAMPLE_BYTES + segmentCount * SEGMENT_BYTES + tripCount * TRIP_BYTES) {
    throw new Error("Invalid native flight detection response size");
  }
  let offset = HEADER_BYTES;
  const read = () => {
    const value = frame.getFloat64(offset, true);
    offset += 8;
    return value;
  };
  const flyingIndexes: number[] = [];
  const samples: FlightSample[] = Array.from({length: count}, (_, index) => {
    const heightAboveGround = read(), flags = read();
    if (flags !== 0 && flags !== 1 && flags !== 2) throw new Error("Invalid native flight sample");
    if (flags === 2) flyingIndexes.push(index);
    return { index, coordinate: [coordinates[index * 2], coordinates[index * 2 + 1]],
      timestamp: times[index], altitude: altitudes[index], groundElevation: ground?.[index] ?? altitudes[index] - heightAboveGround,
      heightAboveGround, resolvable: flags !== 0, flying: flags === 2 };
  });
  const segments: FlightSegment[] = Array.from({length: segmentCount}, () => ({
    startIndex: read(), endIndex: read(), startTime: read(), endTime: read(), pointCount: read(), maxHeightAboveGround: read(),
  }));
  const trips: FlightTrip[] = Array.from({length: tripCount}, () => ({
    startIndex: read(), endIndex: read(), startTime: read(), endTime: read(), flyingPointCount: read(),
    maxHeightAboveGround: read(), p90HeightAboveGround: read(), cruisePointCount: read(), displacementKm: read(),
    motionConsistency: read(),
  }));
  return { thresholdMeters: threshold, totalCount: count, resolvableCount, peakHeightAboveGround,
    flyingCount: flyingIndexes.length, flyingIndexes, samples, segments, trips };
}


/** Airport matching inputs and screening summaries shared by both IPC paths. */
export function unpackFlightSummary(output: Uint8Array, thresholdMeters: number): FlightSummary {
  const frame = new DataView(output.buffer, output.byteOffset, output.byteLength);
  let offset = 0;
  const read = () => {
    const value = frame.getFloat64(offset, true);
    offset += 8;
    return value;
  };
  if (output.byteLength < 56 || read() !== 2) throw new Error("Invalid native flight summary");
  const totalCount = read(), resolvableCount = read(), peakHeightAboveGround = read();
  const gapCount = read(), tripCount = read(), flyingCount = read();
  if (![totalCount, resolvableCount, gapCount, tripCount, flyingCount]
      .every(count => Number.isSafeInteger(count) && count >= 0 && count <= totalCount) ||
      output.byteLength !== 56 + tripCount * 136 + gapCount * 56) {
    throw new Error("Invalid native flight summary size");
  }
  const anchor = (): FlightAnchor => ({timestamp: read(), coordinate: [read(), read()]});
  const leg = (): FlightLeg => ({before: anchor(), after: anchor(), distanceKm: read()});
  const trips: (FlightTrip & {leg: FlightLeg})[] = [];
  for (let index = 0; index < tripCount; index++) {
    trips.push({
      startIndex: read(), endIndex: read(), startTime: read(), endTime: read(), flyingPointCount: read(),
      maxHeightAboveGround: read(), p90HeightAboveGround: read(), cruisePointCount: read(), displacementKm: read(),
      motionConsistency: read(), leg: leg(),
    });
  }
  const untrackedLegs = Array.from({length: gapCount}, leg);
  return {thresholdMeters, totalCount, resolvableCount, peakHeightAboveGround, flyingCount, trips,
    untrackedLegs};
}
