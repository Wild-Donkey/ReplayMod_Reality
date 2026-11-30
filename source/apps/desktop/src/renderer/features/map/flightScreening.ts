import type { MapCoordinate, PointDataset } from "../../../../../../packages/data/src";
import { loadTerrainMetadata, sampleGroundElevations } from "./elevation";
import {
  DEFAULT_FLIGHT_THRESHOLD_METERS,
  unpackFlightDetection,
  unpackFlightSummary,
  type FlightDetectionResult,
} from "../../../shared/flightDetection";
import type { FlightScreeningCache } from "../../../shared/confirmedFlight";

export interface FlightScreeningOptions {
  readonly cache?: FlightScreeningCache | null;
  readonly onCheckpoint?: (cache: FlightScreeningCache) => Promise<void>;
  readonly onDayProgress?: (progress: { readonly day: string; readonly completed: number; readonly total: number }) => void;
}

export interface FlightScreeningRun {
  readonly detection: FlightDetectionResult;
  readonly cache: FlightScreeningCache;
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
  const groundSession = ++nextGroundSession;
  const count = dataset.timelineTimestamps.length;
  const cached = options.cache;
  const cachedWatermarkIndex = cached ? cached.pointCount - 1 : -1;
  const cacheMatches = cached && cached.datasetStartTime === dataset.timelineTimestamps[0]
    && cachedWatermarkIndex >= 0 && dataset.timelineTimestamps[cachedWatermarkIndex] === cached.throughTimestamp
    && (cached.nativeGround ? datasetId !== undefined : cached.groundElevations?.length === cached.pointCount);
  if (cached && !cacheMatches) {
    throw new Error("识别缓存与当前轨迹数据不匹配，请使用“全量重新识别”。");
  }
  const groundElevations = datasetId === undefined ? new Float64Array(count) : undefined;
  let startIndex = cacheMatches ? cachedWatermarkIndex + 1 : 0;
  if (groundElevations && cached?.groundElevations) groundElevations.set(cached.groundElevations);
  const days: Array<{day:string;end:number}> = [];
  if (datasetId !== undefined) {
    const resume = cached ? {
      pointCount: cached.pointCount, datasetStartTime: cached.datasetStartTime,
      throughTimestamp: cached.throughTimestamp, nativeGround: cached.nativeGround, updatedAt: cached.updatedAt,
    } : undefined;
    const ranges = await desktop.beginFlightGround(datasetId, groundSession, resume);
    for (let i = 0; i < ranges.length; i += 3) {
      days.push({day: localDay(ranges[i]), end: ranges[i + 2]});
    }
    if (startIndex && startIndex === count && cached && !cached.nativeGround) {
      await desktop.checkpointFlightGround(datasetId, groundSession);
    }
  } else {
    for (let cursor = 0; cursor < count;) {
      const day = localDay(dataset.timelineTimestamps[cursor]);
      let end = cursor + 1;
      while (end < count && localDay(dataset.timelineTimestamps[end]) === day) end += 1;
      days.push({day,end});
      cursor = end;
    }
  }
  const terrain = datasetId !== undefined && startIndex < count ? await loadTerrainMetadata(apiKey, signal) : undefined;
  const groundCache = (end: number) => groundElevations
    ? {groundElevations: Array.from(groundElevations.subarray(0, end))}
    : {nativeGround: true as const};
  let completedDays = days.filter(day => day.end <= startIndex).length;
  options.onDayProgress?.({
    day: completedDays > 0 ? days[completedDays - 1].day : days[0]?.day ?? "",
    completed: completedDays,
    total: days.length,
  });
  for (const range of days) {
    if (range.end <= startIndex) continue;
    signal.throwIfAborted();
    const day = range.day;
    const endIndex = range.end;
    if (terrain && datasetId !== undefined) {
      const requestId = crypto.randomUUID();
      const abortSampling = () => desktop.cancelFlightDetection(requestId);
      signal.addEventListener("abort", abortSampling, {once: true});
      try {
        await desktop.sampleFlightGroundDay(requestId, datasetId, groundSession, endIndex, terrain.zoom, terrain.tileUrl);
      } finally {
        signal.removeEventListener("abort", abortSampling);
      }
      signal.throwIfAborted();
      await desktop.checkpointFlightGround(datasetId, groundSession);
    } else if (groundElevations) {
      const points: MapCoordinate[] = [];
      for (let index = startIndex; index < endIndex; index++) {
        points.push([dataset.timelineCoordinates[index * 2], dataset.timelineCoordinates[index * 2 + 1]]);
      }
      groundElevations.set(await sampleGroundElevations(points, apiKey, signal), startIndex);
    }
    const checkpoint: FlightScreeningCache = {
      datasetStartTime: dataset.timelineTimestamps[0],
      pointCount: endIndex,
      throughTimestamp: dataset.timelineTimestamps[endIndex - 1],
      throughDay: day,
      updatedAt: new Date().toISOString(),
      ...groundCache(endIndex),
      candidates: cached?.candidates,
      candidateThroughTimestamp: cached?.candidateThroughTimestamp,
    };
    await options.onCheckpoint?.(checkpoint);
    startIndex = endIndex;
    completedDays += 1;
    options.onDayProgress?.({day,completed:completedDays,total:days.length});
  }
  signal.throwIfAborted();
  const watermark = cacheMatches && cached.candidates
    ? cached.candidateThroughTimestamp ?? cached.throughTimestamp
    : Number.NEGATIVE_INFINITY;
  const replaceFromTimestamp = Number.isFinite(watermark) ? watermark - 8 * 3600_000 : Number.NEGATIVE_INFINITY;
  let analysisStartIndex = 0;
  if (datasetId === undefined && Number.isFinite(replaceFromTimestamp)) {
    analysisStartIndex = dataset.timelineTimestamps.findIndex(timestamp => timestamp >= replaceFromTimestamp);
    if (analysisStartIndex < 0) analysisStartIndex = count;
  }
  const tail = (column: readonly number[] | Float64Array, start: number) =>
    column instanceof Float64Array ? column.subarray(start) : Float64Array.from(column.slice(start));
  const id = crypto.randomUUID();
  const abortDetection = () => desktop.cancelFlightDetection(id);
  signal.addEventListener("abort", abortDetection, {once: true});
  let detection: FlightDetectionResult;
  try {
    if (datasetId !== undefined) {
      const packed = await desktop.classifyFlightGround(id, datasetId, groundSession, replaceFromTimestamp, thresholdMeters);
      signal.throwIfAborted();
      detection = unpackFlightSummary(packed, thresholdMeters);
    } else {
      const columns = [
        tail(dataset.timelineCoordinates, analysisStartIndex * 2),
        tail(dataset.timelineTimestamps, analysisStartIndex),
        tail(dataset.timelineAltitudes, analysisStartIndex),
        groundElevations!.subarray(analysisStartIndex),
      ] as const;
      const packed = await desktop.detectFlights(id, ...columns, thresholdMeters);
      signal.throwIfAborted();
      detection = unpackFlightDetection(packed, ...columns, thresholdMeters);
    }
  } finally {
    signal.removeEventListener("abort", abortDetection);
  }
  const finalIndex = Math.max(0,count - 1);
  const finalCache: FlightScreeningCache = count === 0 ? {
    datasetStartTime: Number.NaN, pointCount: 0, throughTimestamp: Number.NaN,
    throughDay: "", updatedAt: new Date().toISOString(), groundElevations: [], candidates: cached?.candidates,
    candidateThroughTimestamp: cached?.candidateThroughTimestamp,
  } : {
    datasetStartTime: dataset.timelineTimestamps[0],
    pointCount: count,
    throughTimestamp: dataset.timelineTimestamps[finalIndex],
    throughDay: localDay(dataset.timelineTimestamps[finalIndex]),
    updatedAt: new Date().toISOString(),
    ...groundCache(count),
    candidates: cached?.candidates,
    candidateThroughTimestamp: cached?.candidateThroughTimestamp,
  };
  return {detection,cache:finalCache,replaceFromTimestamp};
}
