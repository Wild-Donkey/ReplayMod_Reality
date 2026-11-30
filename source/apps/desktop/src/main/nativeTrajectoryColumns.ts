import type { TrajectoryColumnQuery, DerivedTrajectoryColumns } from "../shared/trajectoryColumns";
import { runNativeBinaryJob } from "./nativeBinaryJob";

const bytes = (values: Float64Array | Uint8Array) => Buffer.from(values.buffer, values.byteOffset, values.byteLength);

export async function processNativeTrajectoryColumns(executable: string, query: TrajectoryColumnQuery):
    Promise<DerivedTrajectoryColumns | [number, number]> {
  if (query.kind === "select" && "datasetId" in query) throw new Error("Native dataset query requires the dataset service");
  const timestamps = query.kind === "select" ? query.timestamps : query.raw.timestamps;
  if (!(timestamps instanceof Float64Array) || timestamps.length > 20_000_000) throw new Error("Invalid trajectory timestamps");
  if (query.kind === "select") {
    const input = [bytes(Float64Array.of(1, 0, timestamps.length, query.start, query.duration, 0, 0)), bytes(timestamps)];
    const output = await runNativeBinaryJob(executable, "--trajectory-columns", input, {exactBytes: 16, maxBytes: 16});
    const first = output.readDoubleLE(0), last = output.readDoubleLE(8);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || first > last || last > timestamps.length) {
      throw new Error("Invalid native trajectory input range");
    }
    return [first, last];
  }
  const {raw: {coordinates, altitudes}, result} = query;
  const rowCount = result.pointData.length / 5;
  if (!(coordinates instanceof Float64Array) || coordinates.length !== timestamps.length * 2 ||
      !(altitudes instanceof Float64Array) || altitudes.length !== timestamps.length ||
      !(result.pointData instanceof Float64Array) || !Number.isSafeInteger(rowCount) || rowCount > 3_100_000 ||
      !Number.isSafeInteger(result.pointCount) || result.pointCount < 2 || result.pointCount > rowCount ||
      !(result.altitudePresent instanceof Uint8Array) || result.altitudePresent.length !== Math.ceil(rowCount / 8)) {
    throw new Error("Invalid trajectory merge columns");
  }
  const input = [bytes(Float64Array.of(1, 1, timestamps.length, result.videoStartSeconds,
    result.videoEndSeconds, result.pointCount, rowCount)), bytes(timestamps), bytes(coordinates), bytes(altitudes),
    bytes(result.pointData), bytes(result.altitudePresent)];
  const output = await runNativeBinaryJob(executable, "--trajectory-columns", input, {
    maxBytes: 24 + (timestamps.length + result.pointCount + rowCount) * 32,
  });
  if (output.length < 24 || output.readDoubleLE(0) !== 1) throw new Error("Invalid native trajectory columns header");
  const timelineCount = output.readDoubleLE(8), processedCount = output.readDoubleLE(16);
  if (!Number.isSafeInteger(timelineCount) || timelineCount < result.pointCount || timelineCount > timestamps.length + result.pointCount ||
      !Number.isSafeInteger(processedCount) || processedCount < result.pointCount || processedCount > rowCount ||
      output.length !== 24 + (timelineCount + processedCount) * 32) throw new Error("Invalid native trajectory columns size");
  const data = new Float64Array(output.buffer, output.byteOffset + 24, (timelineCount + processedCount) * 4);
  const columns = (start: number, count: number) => ({
    timestamps: data.subarray(start, start + count),
    coordinates: data.subarray(start + count, start + count * 3),
    altitudes: data.subarray(start + count * 3, start + count * 4),
  });
  return {timeline: columns(0, timelineCount), processed: columns(timelineCount * 4, processedCount)};
}
