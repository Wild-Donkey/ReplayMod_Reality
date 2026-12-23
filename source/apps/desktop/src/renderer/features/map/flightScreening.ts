import type { PointDataset } from "../../../../../../packages/data/src";
import { loadTerrainMetadata } from "./terrainResources";
import {
  DEFAULT_FLIGHT_THRESHOLD_METERS,
  unpackFlightSummary,
  type FlightSummary,
} from "../../../shared/flightDetection";
import type { FlightScreeningProgress, NativeFlightScreeningProgress } from "../../../shared/confirmedFlight";

export interface FlightScreeningOptions {
  readonly cache?: FlightScreeningProgress | null;
  readonly onCheckpoint?: (cache: NativeFlightScreeningProgress) => Promise<void>;
  readonly onDayProgress?: (progress: { readonly day: string; readonly completed: number; readonly total: number }) => void;
}

export interface FlightScreeningRun {
  readonly detection: FlightSummary;
  readonly cache: NativeFlightScreeningProgress;
  /** 旧候选航班在该时间之后由本次结果替换。 */
  readonly replaceFromTimestamp: number;
}

let nextGroundSession = 0;

const localDay = (timestamp: number): string => {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

/**
 * 对整条时间线执行“飞行点”筛查：采样每个打点正下方的 DEM 地面海拔，
 * 再按默认 100 m 离地阈值识别。显示层重构完成后可直接消费返回结果。
 *
 * 注意：打点 GPS 海拔多为 WGS84 椭球高，而 terrain-rgb-v2 为 EGM96 正
 * （大地水准面）高，二者基准可能存在系统性偏差；100 m 阈值已远大于常
 * 规建筑高度与该基准差，故按业务规则直接比较，不做基准换算。
 */
export async function screenDatasetFlight(
  dataset: PointDataset,
  apiKey: string,
  signal: AbortSignal,
  thresholdMeters: number = DEFAULT_FLIGHT_THRESHOLD_METERS,
  options: FlightScreeningOptions = {},
): Promise<FlightScreeningRun> {
  const desktop = window.replaymod;
  if (!desktop) throw new Error("飞行识别需要桌面应用");
  const datasetId = dataset.nativeDatasetId;
  if (datasetId === undefined) throw new Error("飞行识别需要已载入的原生位置数据。");
  const groundSession = ++nextGroundSession;
  const timestamps = dataset.timelineTimestamps;
  const count = timestamps.length;
  const cached = options.cache;
  const cachedWatermarkIndex = cached ? cached.pointCount - 1 : -1;
  if (cached && (cached.datasetStartTime !== timestamps[0] || cachedWatermarkIndex < 0 ||
      timestamps[cachedWatermarkIndex] !== cached.throughTimestamp)) {
    throw new Error("识别缓存与当前轨迹数据不匹配，请使用“全量重新识别”。");
  }
  const startIndex = cachedWatermarkIndex + 1;
  const resume = cached ? {
    pointCount: cached.pointCount, datasetStartTime: cached.datasetStartTime,
    throughTimestamp: cached.throughTimestamp, nativeGround: cached.nativeGround, updatedAt: cached.updatedAt,
  } : undefined;
  signal.throwIfAborted();
  const ranges = await desktop.beginFlightGround(datasetId, groundSession, resume);
  signal.throwIfAborted();
  const days = Array.from({length: ranges.length / 3}, (_, index) =>
    ({day: localDay(ranges[index * 3]), end: ranges[index * 3 + 2]}));
  if (startIndex && startIndex === count && cached && !cached.nativeGround) {
    await desktop.checkpointFlightGround(datasetId, groundSession);
  }
  const checkpoint = (end: number, day: string): NativeFlightScreeningProgress => ({
    datasetStartTime: timestamps[0],
    pointCount: end,
    throughTimestamp: timestamps[end - 1],
    throughDay: day,
    updatedAt: new Date().toISOString(),
    nativeGround: true,
    candidates: cached?.candidates,
    candidateThroughTimestamp: cached?.candidateThroughTimestamp,
  });
  const runRequest = async <T>(request: (id: string) => Promise<T>): Promise<T> => {
    signal.throwIfAborted();
    const id = crypto.randomUUID();
    const abort = () => desktop.cancelFlightDetection(id);
    signal.addEventListener("abort", abort, {once: true});
    try {
      const result = await request(id);
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };

  let completedDays = days.filter(day => day.end <= startIndex).length;
  options.onDayProgress?.({
    day: days[Math.max(0, completedDays - 1)]?.day ?? "",
    completed: completedDays,
    total: days.length,
  });
  const terrain = completedDays < days.length ? await loadTerrainMetadata(apiKey, signal) : undefined;
  if (terrain) {
    for (const {day, end} of days.slice(completedDays)) {
      await runRequest(id => desktop.sampleFlightGroundDay(id, datasetId, groundSession, end, terrain.zoom, terrain.tileUrl));
      await desktop.checkpointFlightGround(datasetId, groundSession);
      signal.throwIfAborted();
      await options.onCheckpoint?.(checkpoint(end, day));
      completedDays += 1;
      options.onDayProgress?.({day, completed: completedDays, total: days.length});
    }
  }

  const watermark = cached?.candidates ? cached.candidateThroughTimestamp ?? cached.throughTimestamp : Number.NEGATIVE_INFINITY;
  const replaceFromTimestamp = Number.isFinite(watermark) ? watermark - 8 * 3600_000 : Number.NEGATIVE_INFINITY;
  const packed = await runRequest(id => desktop.classifyFlightGround(id, datasetId, groundSession, replaceFromTimestamp, thresholdMeters));
  return {detection: unpackFlightSummary(packed, thresholdMeters),
    cache: checkpoint(count, days.at(-1)?.day ?? ""), replaceFromTimestamp};
}
