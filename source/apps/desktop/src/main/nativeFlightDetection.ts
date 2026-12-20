import { DEFAULT_TRIP_BRIDGE_GAP_MS } from "../shared/flightDetection";
import { runNativeBinaryJob } from "./nativeBinaryJob";

const HEADER_BYTES = 6 * 8;
const SAMPLE_BYTES = 2 * 8;
const SEGMENT_BYTES = 6 * 8;
const TRIP_BYTES = 10 * 8;

export async function detectNativeFlights(executable: string, coordinates: Float64Array, times: Float64Array,
    altitudes: Float64Array, ground: Float64Array, threshold: number,
    bridge = DEFAULT_TRIP_BRIDGE_GAP_MS, signal?: AbortSignal, compact = false): Promise<Uint8Array> {
  if (![coordinates, times, altitudes, ground].every(column => column instanceof Float64Array)) {
    throw new Error("Invalid flight detection columns");
  }
  const count = times.length;
  if (coordinates.length !== count * 2 || altitudes.length !== count || ground.length !== count ||
      count > 20_000_000 || !Number.isFinite(threshold) || threshold < 0 || !Number.isFinite(bridge) || bridge < 0) {
    throw new Error("Invalid flight detection request");
  }
  const input = Buffer.allocUnsafe((4 + count * 5) * 8);
  let offset = 0;
  for (const value of [compact ? 2 : 1, count, threshold, bridge]) offset = input.writeDoubleLE(value, offset);
  for (let index = 0; index < count; index++) {
    offset = input.writeDoubleLE(coordinates[index * 2], offset);
    offset = input.writeDoubleLE(coordinates[index * 2 + 1], offset);
    offset = input.writeDoubleLE(times[index], offset);
    offset = input.writeDoubleLE(altitudes[index], offset);
    offset = input.writeDoubleLE(ground[index], offset);
  }
  const output = await runNativeBinaryJob(executable, "--detect-flights", input, {
    maxBytes: compact ? 56 + count * (136 + 56) : HEADER_BYTES + count * (SAMPLE_BYTES + SEGMENT_BYTES + TRIP_BYTES), signal,
  });
  return output;
}
