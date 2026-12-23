import path from "node:path";
import type { OrientationSample } from "../../../../packages/media/src/types";
import type { NativeMotionDisplay } from "../shared/trajectoryColumns";
import type { PointDataset } from "../../../../packages/data/src";
import { decodeFootprintPaths, footprintLodModes, type FootprintLodResult, type FootprintLodView } from "../shared/footprintLod";
import { frameMetricStride, timelineMetricOperations, timelineQueryTimes, type TimelineMetricQuery } from "../shared/timelineMetrics";
import type { NativeHeadingTrack, NativeTrailInput } from "../shared/gpuOverlay";
import { NativeBinarySession } from "./nativeBinarySession";

const MAX_FRAME_BYTES = 256 * 1024 * 1024;
enum Operation { Import, Timeline, Footprint, Select, Release, Fit, Cancel, Ping = 10, GroundBegin, GroundPlan, GroundTile, GroundCheckpoint, GroundFlights, ExportSlice, FitExport, CourseTrack, HeadingTrack, RestoreLegacy }

interface Pending {
  resolve: (payload: Buffer) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  progress?: (update: {completed: number; total: number}) => void;
}

export function encodeFlightGroundSnapshot(first: number, through: number, elevations: ArrayLike<number>) {
  const snapshot = Buffer.allocUnsafe(32 + elevations.length * 8);
  snapshot.write("RMRDEM01");
  snapshot.writeDoubleLE(elevations.length, 8);
  snapshot.writeDoubleLE(first, 16);
  snapshot.writeDoubleLE(through, 24);
  for (let i = 0; i < elevations.length; i++) snapshot.writeDoubleLE(elevations[i], 32 + i * 8);
  return snapshot;
}

export class NativeDatasets {
  private stream?: NativeBinarySession;
  private requestId = 0;
  private datasetId = 0;
  private orientationRevision?: string;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly executable: string) {}

  async ping(signal?: AbortSignal) {
    const reply = await this.request(Operation.Ping, 1, [], signal);
    if (reply.length !== 0) throw new Error("Invalid C++ dataset service ping response");
  }

  async import(filename: string, photoFilename: string | null, snapshot = "", sourceName?: string): Promise<PointDataset> {
    if (filename.includes("\0") || photoFilename?.includes("\0") || snapshot.includes("\0")) throw new Error("Invalid CSV source");
    const nativeDatasetId = ++this.datasetId;
    const buffer = await this.request(Operation.Import, nativeDatasetId, [Buffer.from(filename + "\0" + (photoFilename ?? "") + "\0" + snapshot + "\0")]);
    return this.displayDataset(buffer, nativeDatasetId,
      sourceName ?? (photoFilename ? `${path.basename(filename)} + ${path.basename(photoFilename)}` : path.basename(filename)));
  }

  async restoreLegacySnapshot(dataset: PointDataset): Promise<PointDataset> {
    const {footprintTimestamps, footprintCoordinates, photoTimestamps, photoCoordinates, timelineAltitudes} = dataset;
    const ground = footprintTimestamps.length, photos = photoTimestamps.length;
    if (footprintCoordinates.length !== ground * 2 || photoCoordinates.length !== photos * 2 ||
        timelineAltitudes.length !== ground + photos) throw new Error("旧版位置快照的列长度无效。");
    const column = (values: readonly number[] | Float64Array) => values instanceof Float64Array ? values : Float64Array.from(values);
    const id = ++this.datasetId;
    const buffer = await this.request(Operation.RestoreLegacy, id, [
      Float64Array.of(ground, photos, dataset.skippedRowCount, ...dataset.bounds, ...dataset.timeBounds),
      column(footprintTimestamps), column(footprintCoordinates), column(photoTimestamps), column(photoCoordinates), column(timelineAltitudes),
    ]);
    return this.displayDataset(buffer, id, dataset.sourceName);
  }

  private displayDataset(buffer: Buffer, nativeDatasetId: number, sourceName: string): PointDataset {
    const values = this.columns(buffer, 9);
    const [footprintPointCount, photoPointCount, skippedRowCount, west, south, east, north, start, end] = values;
    const pointCount = footprintPointCount + photoPointCount;
    const mixed = footprintPointCount > 0 && photoPointCount > 0;
    if (![footprintPointCount, photoPointCount, skippedRowCount].every(value => Number.isSafeInteger(value) && value >= 0) ||
        pointCount < 1 || values.length !== 9 + pointCount * (mixed ? 7 : 4)) {
      throw new Error("Invalid native dataset display columns");
    }
    let offset = 9;
    const take = (length: number) => {
      const column = values.subarray(offset, offset + length);
      offset += length;
      return column;
    };
    const footprintTimestamps = take(footprintPointCount), footprintCoordinates = take(footprintPointCount * 2);
    const photoTimestamps = take(photoPointCount), photoCoordinates = take(photoPointCount * 2);
    const timelineTimestamps = mixed ? take(pointCount) : footprintPointCount ? footprintTimestamps : photoTimestamps;
    const timelineCoordinates = mixed ? take(pointCount * 2) : footprintPointCount ? footprintCoordinates : photoCoordinates;
    return {
      nativeDatasetId,
      sourceName,
      footprintTimestamps, footprintCoordinates, photoTimestamps, photoCoordinates, timelineTimestamps, timelineCoordinates,
      timelineAltitudes: take(pointCount), footprintPointCount, photoPointCount, pointCount, skippedRowCount,
      bounds: [west, south, east, north], timeBounds: [start, end],
    };
  }

  async select(id: number, start: number, duration: number): Promise<[number, number]> {
    const values = this.columns(await this.request(Operation.Select, id, [Float64Array.of(start, duration)]), 2);
    if (values.length !== 2 || !values.every(Number.isSafeInteger) || values[0] < 0 || values[1] < values[0]) {
      throw new Error("Invalid native trajectory range");
    }
    return [values[0], values[1]];
  }

  async exportTracks(id: number, start: number, end: number, showMap: boolean, signal?: AbortSignal) {
    const [trajectory, movement] = await Promise.all([
      this.exportSlice(id, start - 61_000, end + 4_000, signal),
      showMap ? this.courseTrack(id, start, end, signal) : undefined,
    ]);
    return {trajectory, movement};
  }

  async exportSlice(id: number, start: number, end: number, signal?: AbortSignal): Promise<PointDataset> {
    const values = this.columns(await this.request(Operation.ExportSlice, id, [Float64Array.of(start, end)], signal), 12);
    const [timelineCount, gpsCount, processedCount, derived, processedStart, processedEnd, west, south, east, north, first, last] = values;
    if (![timelineCount, gpsCount, processedCount].every(count => Number.isSafeInteger(count) && count >= 0) ||
        (derived !== 0 && derived !== 1) || values.length !== 12 + timelineCount * 4 + (gpsCount + processedCount) * 3) {
      throw new Error("Invalid native export trajectory columns");
    }
    let offset = 12;
    const take = (count: number) => {
      const column = values.subarray(offset, offset + count);
      offset += count;
      return column;
    };
    const timelineTimestamps = take(timelineCount), timelineCoordinates = take(timelineCount * 2), timelineAltitudes = take(timelineCount);
    const footprintTimestamps = take(gpsCount), footprintCoordinates = take(gpsCount * 2);
    const processedMotion: PointDataset["processedMotion"] = derived ? {footprintTimestamps: take(processedCount),
      footprintCoordinates: take(processedCount * 2), timeBounds: [processedStart, processedEnd]} : undefined;
    return {nativeDatasetId: id, sourceName: "", timelineTimestamps, timelineCoordinates, timelineAltitudes,
      footprintTimestamps, footprintCoordinates, processedMotion, footprintPointCount: gpsCount, pointCount: timelineCount,
      photoPointCount: 0, skippedRowCount: 0, photoTimestamps: [], photoCoordinates: [],
      bounds: [west, south, east, north], timeBounds: [first, last]};
  }

  async courseTrack(id: number, start: number, end: number, signal?: AbortSignal): Promise<NativeTrailInput> {
    const values = this.columns(await this.request(Operation.CourseTrack, id, [Float64Array.of(start, end)], signal), 4);
    const [positionCount, coverageCount, first, last] = values;
    if (![positionCount, coverageCount].every(count => Number.isSafeInteger(count) && count >= 0) ||
        values.length !== 4 + positionCount * 3 + coverageCount) {
      throw new Error("Invalid native export course columns");
    }
    return {
      timelineTimestamps: values.subarray(4, 4 + positionCount),
      timelineCoordinates: values.subarray(4 + positionCount, 4 + positionCount * 3),
      processedMotion: {footprintTimestamps: values.subarray(4 + positionCount * 3), footprintCoordinates: [], timeBounds: [first, last]},
    };
  }

  async headingTrack(id: number, start: number, end: number, mediaStart: number,
    columns: Pick<NativeHeadingTrack, "times" | "headings">, signal?: AbortSignal): Promise<NativeHeadingTrack | undefined> {
    const {times, headings} = columns;
    if (!times.length) return undefined;
    if (times.length !== headings.length) throw new Error("Invalid heading source columns");
    const values = this.columns(await this.request(Operation.HeadingTrack, id,
      [Float64Array.of(start, end, mediaStart, times.length), times, headings], signal), 2);
    const [sampleCount, anchorCount] = values;
    if (![sampleCount, anchorCount].every(count => Number.isSafeInteger(count) && count >= 0) ||
        values.length !== 2 + (sampleCount + anchorCount) * 2) throw new Error("Invalid native export heading columns");
    const anchorsOffset = 2 + sampleCount * 2;
    return {start: mediaStart, times: values.subarray(2, 2 + sampleCount), headings: values.subarray(2 + sampleCount, anchorsOffset),
      anchors: Array.from({length: anchorCount}, (_, i) => ({time: values[anchorsOffset + i * 2], offset: values[anchorsOffset + i * 2 + 1]}))};
  }

  async timeline(id: number, query: TimelineMetricQuery) {
    const {operation, start, end, count, bandwidth} = query;
    const times = timelineQueryTimes(query);
    const opcode = timelineMetricOperations.indexOf(operation);
    const stride = frameMetricStride(operation);
    const pixels = operation === "footprintPixels" || operation === "photoPixels";
    const explicit = operation === "coverage" || stride > 0;
    if (opcode < 0 || !Number.isSafeInteger(count) || count < (pixels ? 1 : 0) || count > 1_000_000 ||
        (explicit && (!(times instanceof Float64Array) || times.length !== count))) throw new Error("Invalid timeline query");
    const request: Float64Array[] = [Float64Array.of(opcode, start, end, count, bandwidth ?? 0)];
    if (explicit && times) request.push(times);
    const values = this.columns(await this.request(Operation.Timeline, id, request));
    if (values.length !== (stride ? count * stride : explicit || pixels ? count : count + 1)) {
      throw new Error("Invalid native timeline result");
    }
    return values;
  }

  async footprint(id: number, view: FootprintLodView, excluded: readonly (readonly [number, number])[] = []): Promise<FootprintLodResult> {
    const {previous, zoom, latitude, diameter, west, east, south, north, nativePaths} = view;
    const values = this.columns(await this.request(Operation.Footprint, id, [
      Float64Array.of(footprintLodModes.indexOf(previous), zoom, latitude, diameter, west, east, south, north, excluded.length),
      Float64Array.from(excluded.flat()),
      Float64Array.of(nativePaths ? 1 : 0),
    ]), 2);
    const lod = footprintLodModes[values[0]];
    const invalid = () => new Error("Invalid native footprint result");
    if (!lod || values[1] !== values.length - 2) throw invalid();
    if (lod !== "line") {
      if (values[1] % 2 !== 0) throw invalid();
      return {lod, coordinates: values.subarray(2)};
    }
    if (!nativePaths) {
      if (values[1] !== 0) throw invalid();
      return {lod};
    }
    return {lod, paths: decodeFootprintPaths(values.subarray(2))};
  }

  hasOrientation(revision: string) {
    return this.orientationRevision === revision;
  }

  async fit(id: number, start: number, end: number, rate: number, orientation: readonly OrientationSample[] | undefined,
    signal: AbortSignal, progress: (update: {completed: number; total: number}) => void, revision = ""): Promise<NativeMotionDisplay> {
    return this.requestFit(Operation.Fit, id, start, end, rate, orientation, signal, progress, revision, (values, nativeDatasetId) => {
      const [version, pointCount, contextCount, fittedWindows, attitudeConstraints, , , bridgedIntervals,
        videoEndSeconds, columnVersion, timelineCount, processedCount] = values;
      if (version !== 3 || columnVersion !== 1 ||
          ![pointCount, contextCount, fittedWindows, attitudeConstraints, bridgedIntervals, timelineCount, processedCount]
            .every(value => Number.isSafeInteger(value) && value >= 0) ||
          pointCount < 2 || timelineCount < pointCount || processedCount < pointCount ||
          values.length !== 12 + (timelineCount + processedCount) * 4) throw new Error("Invalid native trajectory display");
      const read = (offset: number, count: number) => ({
        timestamps: values.subarray(offset, offset + count),
        coordinates: values.subarray(offset + count, offset + count * 3),
        altitudes: values.subarray(offset + count * 3, offset + count * 4),
      });
      return {
        nativeDatasetId, pointCount, videoStartSeconds: start, videoEndSeconds, fittedWindows, attitudeConstraints, bridgedIntervals,
        display: {timeline: read(12, timelineCount), processed: read(12 + timelineCount * 4, processedCount)},
        reason: attitudeConstraints ? "使用 DJI 姿态约束轨迹方向。" : "使用 GPS 和运动平滑约束拟合轨迹。",
      };
    });
  }

  fitForExport(id: number, start: number, end: number, rate: number, orientation: readonly OrientationSample[] | undefined,
    signal: AbortSignal, progress: (update: {completed: number; total: number}) => void, revision = "") {
    return this.requestFit(Operation.FitExport, id, start, end, rate, orientation, signal, progress, revision, (values, nativeDatasetId) => {
      const [version, pointCount, , , attitudeConstraints] = values;
      if (values.length !== 9 || version !== 3 || !Number.isSafeInteger(pointCount) || pointCount < 2 ||
          !Number.isSafeInteger(attitudeConstraints) || attitudeConstraints < 0) throw new Error("Invalid native export trajectory fit");
      return {nativeDatasetId, pointCount, attitudeConstraints};
    });
  }

  private async requestFit<T>(operation: Operation.Fit | Operation.FitExport, id: number, start: number, end: number, rate: number,
    orientation: readonly OrientationSample[] | undefined, signal: AbortSignal,
    progress: (update: {completed: number; total: number}) => void, revision: string,
    decode: (values: Float64Array, nativeDatasetId: number) => T): Promise<T> {
    const nativeDatasetId = ++this.datasetId;
    const samples = new Float64Array((orientation?.length ?? 0) * 5);
    orientation?.forEach(({timeSeconds, quaternion}, index) => {
      samples[index * 5] = timeSeconds;
      samples.set(quaternion, index * 5 + 1);
    });
    try {
      const values = this.columns(await this.request(operation, id, [
        Float64Array.of(nativeDatasetId, start, end, rate, Number(orientation !== undefined)), Buffer.from(revision + "\0"), samples,
      ], signal, progress), 9);
      signal.throwIfAborted();
      this.orientationRevision = revision;
      return decode(values, nativeDatasetId);
    } catch (error) {
      void this.release(nativeDatasetId).catch(() => {});
      throw error;
    }
  }

  async beginFlightGround(id: number, session: number, count: number, first: number, through: number,
    filename: string) {
    const days = this.columns(await this.request(Operation.GroundBegin, id, [
      Float64Array.of(session, count, first, through), Buffer.from(filename + "\0"),
    ]));
    if (days.length % 3) throw new Error("Invalid native screening days");
    return days;
  }

  async planFlightGround(id: number, session: number, end: number, zoom: number) {
    const values = this.columns(await this.request(Operation.GroundPlan, id, [Float64Array.of(session, end, zoom)]));
    if (values.length % 2) throw new Error("Invalid terrain sampling plan");
    return values;
  }

  async sampleFlightGround(id: number, session: number, tile: number, filename: string) {
    if (!filename || filename.includes("\0")) throw new Error("Invalid terrain file");
    await this.request(Operation.GroundTile, id, [Float64Array.of(session, tile), Buffer.from(filename + "\0")]);
  }

  async checkpointFlightGround(id: number, session: number, filename: string) {
    await this.request(Operation.GroundCheckpoint, id, [Float64Array.of(session), Buffer.from(filename + "\0")]);
  }

  classifyFlightGround(id: number, session: number, watermark: number, threshold: number, signal: AbortSignal) {
    return this.request(Operation.GroundFlights, id, [Float64Array.of(session, watermark, threshold)], signal);
  }

  async release(id: number) {
    if (this.stream) await this.request(Operation.Release, id, []);
  }

  close() {
    if (this.stream) this.fail(this.stream, new Error("Native dataset service closed"));
  }

  private columns(buffer: Buffer, minimum = 0) {
    if (buffer.byteLength % 8 !== 0 || buffer.byteLength < minimum * 8) throw new Error("Invalid native dataset columns");
    return new Float64Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 8);
  }

  private request(operation: Operation, dataset: number, payload: readonly (Float64Array | Uint8Array)[],
    signal?: AbortSignal, progress?: Pending["progress"]): Promise<Buffer> {
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(dataset) || dataset < 1) return Promise.reject(new Error("Invalid native dataset"));
    const size = payload.reduce((total, value) => total + value.byteLength, 0);
    if (size > MAX_FRAME_BYTES) return Promise.reject(new Error("Native dataset request is too large"));
    const stream = this.stream ?? new NativeBinarySession(this.executable, "--datasets");
    if (!this.stream) {
      this.stream = stream;
      void this.read(stream);
    }
    const id = ++this.requestId;
    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      };
      const cancel = (error: Error) => {
        if (!this.pending.delete(id)) return;
        finish();
        if ((operation === Operation.Fit || operation === Operation.FitExport || operation === Operation.GroundFlights) && this.stream === stream) {
          stream.write(Float64Array.of(++this.requestId, Operation.Cancel, id, 0));
        }
        reject(error);
      };
      const abort = () => cancel(signal?.reason ?? new Error("Native dataset request cancelled"));
      const timer = setTimeout(() => cancel(new Error("Native dataset request timed out")), 60_000).unref();
      this.pending.set(id, {resolve, reject, cleanup: finish, progress});
      signal?.addEventListener("abort", abort, {once: true});
      try {
        stream.write(Float64Array.of(id, operation, dataset, size));
        for (const part of payload) if (part.byteLength) stream.write(part);
      } catch (error) {
        this.fail(stream, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private async read(stream: NativeBinarySession) {
    try {
      while (this.stream === stream) {
        const header = await stream.read(24);
        const id = header.readDoubleLE(0), status = header.readDoubleLE(8), size = header.readDoubleLE(16);
        if (!Number.isSafeInteger(id) || id < 1 || (status !== 0 && status !== 1 && status !== 2) ||
            !Number.isSafeInteger(size) || size < 0 || size > MAX_FRAME_BYTES) throw new Error("Invalid native dataset frame");
        const payload = await stream.read(size);
        const pending = this.pending.get(id);
        if (!pending) continue;
        if (status === 2) {
          if (payload.length !== 16) throw new Error("Invalid native progress");
          pending.progress?.({completed: payload.readDoubleLE(0), total: payload.readDoubleLE(8)});
          continue;
        }
        this.pending.delete(id);
        pending.cleanup();
        if (status === 0) pending.resolve(payload);
        else pending.reject(new Error(payload.toString("utf8")));
      }
    } catch (error) {
      this.fail(stream, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private fail(stream: NativeBinarySession, error: Error) {
    if (this.stream !== stream) return;
    this.stream = undefined;
    this.orientationRevision = undefined;
    stream.close();
    for (const {reject, cleanup} of this.pending.values()) {
      cleanup();
      reject(error);
    }
    this.pending.clear();
  }
}
