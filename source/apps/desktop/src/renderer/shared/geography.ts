import { sortedBound } from "./sortedBounds";
import { geographyWasm } from "./geographyWasm";

type GeographyExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  free(pointer: number): void;
  flight_airport_confidence(distanceKm: number, searchRadiusKm: number, highConfidenceKm: number): 0 | 1 | 2;
  flight_accept_trip(durationMs: number, displacementKm: number, motionConsistency: number, airportEvidence: number,
    minDurationMs: number, minDisplacementKm: number, minMotionConsistency: number): 0 | 1;
  flight_select_untracked(intervals: number, trackedCount: number, candidates: number, count: number, accepted: number): void;
  geo_export_slice(count: number, start: number, end: number): number;
  geo_clip_trail(points: number, count: number, center: number, output: number): number;
  geo_trail_start(first: number, time: number, processed: number, count: number, from: number, to: number): number;
  geo_trail_stride(count: number): number;
  geo_trail_duration(): number;
  geo_sample_position(lonA: number, latA: number, lonB: number, latB: number, timeA: number, timeB: number, timestamp: number): number;
  geo_sample_instruments(lonA: number, latA: number, lonB: number, latB: number, timeA: number, timeB: number,
    timestamp: number, altitudeA: number, altitudeB: number, speed: number): number;
  geo_apply_routes(timestamps: number, positions: number, length: number, routes: number, routeCount: number, coordinates: number, lengths: number): void;
  geo_trajectory_columns(positions: number, length: number, distances: number, headings: number): void;
  geo_distance(lonA: number, latA: number, lonB: number, latB: number): number;
  geo_bearing(lonA: number, latA: number, lonB: number, latB: number): number;
  geo_longitude_delta(longitude: number, reference: number): number;
};

const bytes = Uint8Array.from(atob(geographyWasm), character => character.charCodeAt(0));
let exportTimestamps: ArrayLike<number> | undefined;
const geography = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
  trajectory: {timestamp_at: (index: number) => exportTimestamps![index >>> 0]},
}).exports as GeographyExports;

export function haversineMetres(a: readonly number[], b: readonly number[]) {
  return geography.geo_distance(a[0], a[1], b[0], b[1]);
}

export function haversineKm(a: readonly number[], b: readonly number[]) {
  return haversineMetres(a, b) / 1000;
}

export function directionBearing(a: readonly number[], b: readonly number[]) {
  return geography.geo_bearing(a[0], a[1], b[0], b[1]);
}

export const normalizeLongitudeDelta = geography.geo_longitude_delta;


export function fillTrajectoryColumns(positions: Float64Array, distances: Float64Array, headings: Float32Array) {
  const length = distances.length;
  if (positions.length !== length * 2 || headings.length !== length) {
    throw new RangeError("Invalid trajectory column lengths");
  }
  if (!length) return;
  const size = positions.byteLength + distances.byteLength + headings.byteLength;
  if (size > 0xffff_ffff) throw new RangeError("Trajectory exceeds WebAssembly address space");
  const pointer = geography.malloc(size) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate trajectory columns");
  try {
    const distanceOffset = pointer + positions.byteLength;
    const headingOffset = distanceOffset + distances.byteLength;
    const memory = geography.memory.buffer;
    new Float64Array(memory, pointer, positions.length).set(positions);
    geography.geo_trajectory_columns(pointer, length, distanceOffset, headingOffset);
    distances.set(new Float64Array(memory, distanceOffset, length));
    headings.set(new Float32Array(memory, headingOffset, length));
  } finally {
    geography.free(pointer);
  }
}

export function applyFlightRoutes(timestamps: Float64Array, positions: Float64Array, routes: readonly {
  startTime: number;
  endTime: number;
  path: readonly (readonly [number, number])[];
}[]) {
  if (!timestamps.length || !routes.length) return;
  const pointCount = routes.reduce((count, route) => count + route.path.length, 0);
  const size = timestamps.byteLength + positions.byteLength + (routes.length * 3 + pointCount * 3) * 8;
  if (size > 0xffff_ffff) throw new RangeError("Flight routes exceed WebAssembly address space");
  const pointer = geography.malloc(size) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate flight routes");
  try {
    const positionOffset = pointer + timestamps.byteLength;
    const routeOffset = positionOffset + positions.byteLength;
    const coordinateOffset = routeOffset + routes.length * 24;
    const lengthOffset = coordinateOffset + pointCount * 16;
    const memory = geography.memory.buffer;
    new Float64Array(memory, pointer, timestamps.length).set(timestamps);
    const nativePositions = new Float64Array(memory, positionOffset, positions.length);
    nativePositions.set(positions);
    const nativeRoutes = new Float64Array(memory, routeOffset, routes.length * 3);
    const coordinates = new Float64Array(memory, coordinateOffset, pointCount * 2);
    let pointOffset = 0;
    for (const [index, route] of routes.entries()) {
      nativeRoutes.set([route.startTime, route.endTime, route.path.length], index * 3);
      for (const point of route.path) {
        coordinates.set(point, pointOffset);
        pointOffset += 2;
      }
    }
    geography.geo_apply_routes(pointer, positionOffset, timestamps.length, routeOffset, routes.length, coordinateOffset, lengthOffset);
    positions.set(nativePositions);
  } finally {
    geography.free(pointer);
  }
}

export function samplePosition(coordinates: ArrayLike<number>, timestamps: ArrayLike<number>,
  left: number, right: number, timestamp: number) {
  const pointer = geography.geo_sample_position(coordinates[left * 2], coordinates[left * 2 + 1],
    coordinates[right * 2], coordinates[right * 2 + 1], timestamps[left], timestamps[right], timestamp);
  const [longitude, latitude, fraction] = new Float64Array(geography.memory.buffer, pointer, 3);
  return {position: [longitude, latitude] as [number, number], fraction};
}

export function sampleInstruments(coordinates: ArrayLike<number>, timestamps: ArrayLike<number>,
  altitudes: ArrayLike<number>, left: number, right: number, timestamp: number, speedOverride: number) {
  const pointer = geography.geo_sample_instruments(coordinates[left * 2], coordinates[left * 2 + 1],
    coordinates[right * 2], coordinates[right * 2 + 1], timestamps[left], timestamps[right], timestamp,
    altitudes[left], altitudes[right], speedOverride);
  const [speed, altitude, grade] = new Float64Array(geography.memory.buffer, pointer, 3);
  return {speed, altitude, grade};
}

export interface TrailPoint {x: number; y: number; time: number}

export const MINIMAP_TRAIL_MILLISECONDS = geography.geo_trail_duration();
export const trailStride = geography.geo_trail_stride;

export function clipTrail(points: readonly TrailPoint[], size: number) {
  const segments: [TrailPoint, TrailPoint][] = [];
  if (points.length < 2) return segments;
  const inputBytes = points.length * 24;
  const outputBytes = (points.length - 1) * 48;
  if (inputBytes + outputBytes > 0xffff_ffff) throw new RangeError("Trail exceeds WebAssembly address space");
  const pointer = geography.malloc(inputBytes + outputBytes) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate trail points");
  try {
    const memory = geography.memory.buffer;
    const packed = new Float64Array(memory, pointer, points.length * 3);
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      packed[i * 3] = point.x;
      packed[i * 3 + 1] = point.y;
      packed[i * 3 + 2] = point.time;
    }
    const output = pointer + inputBytes;
    const count = geography.geo_clip_trail(pointer, points.length, size / 2, output);
    const clipped = new Float64Array(memory, output, count * 6);
    for (let i = 0; i < clipped.length; i += 6) {
      segments.push([
        {x: clipped[i], y: clipped[i + 1], time: clipped[i + 2]},
        {x: clipped[i + 3], y: clipped[i + 4], time: clipped[i + 5]},
      ]);
    }
    return segments;
  } finally {
    geography.free(pointer);
  }
}

export function trailStart(first: number, timestamp: number, processed?: {
  timeBounds: readonly [number, number];
  footprintTimestamps: ArrayLike<number>;
}) {
  if (!processed || !processed.footprintTimestamps.length ||
      timestamp < processed.timeBounds[0] || timestamp > processed.timeBounds[1]) {
    return geography.geo_trail_start(first, timestamp, 0, 0, 0, 0);
  }
  // Transfer only the visible interval and its immediately adjacent fixes.
  const times = processed.footprintTimestamps;
  const left = Math.max(0, sortedBound(times, timestamp - MINIMAP_TRAIL_MILLISECONDS) - 1);
  const right = Math.min(times.length, sortedBound(times, timestamp, true) + 1);
  const count = right - left;
  if (count > 0x1fff_ffff) throw new RangeError("Trail timestamps exceed WebAssembly address space");
  const pointer = geography.malloc(count * 8) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate trail timestamps");
  try {
    const nativeTimes = new Float64Array(geography.memory.buffer, pointer, count);
    for (let i = 0; i < count; i++) nativeTimes[i] = times[left + i];
    return geography.geo_trail_start(first, timestamp, pointer, count, ...processed.timeBounds);
  } finally {
    geography.free(pointer);
  }
}


export const flightAirportConfidence = geography.flight_airport_confidence;
export const acceptFlightTrip = geography.flight_accept_trip;

export function selectUntrackedFlights(tracked: readonly {startTime: number; endTime: number}[],
  candidates: readonly {startTime: number; endTime: number; departureCode: string | null; arrivalCode: string | null}[]) {
  if (!candidates.length) return new Uint8Array();
  const intervalBytes = (tracked.length + candidates.length) * 16;
  const candidateBytes = candidates.length * 32;
  const allocation = intervalBytes + candidateBytes + candidates.length;
  if (allocation > 0xffff_ffff) throw new RangeError("Flight candidates exceed WebAssembly address space");
  const pointer = geography.malloc(allocation) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate flight candidates");
  try {
    const memory = geography.memory.buffer;
    const intervals = new Float64Array(memory, pointer, tracked.length * 2);
    for (const [index, flight] of tracked.entries()) {
      intervals[index * 2] = flight.startTime;
      intervals[index * 2 + 1] = flight.endTime;
    }
    const airportIds = new Map<string, number>([["", 1]]);
    const airportId = (code: string | null) => {
      if (code === null) return 0;
      const existing = airportIds.get(code);
      if (existing !== undefined) return existing;
      const id = airportIds.size + 1;
      airportIds.set(code, id);
      return id;
    };
    const candidatePointer = pointer + intervalBytes;
    const packed = new Float64Array(memory, candidatePointer, candidates.length * 4);
    for (const [index, flight] of candidates.entries()) {
      const offset = index * 4;
      packed[offset] = flight.startTime;
      packed[offset + 1] = flight.endTime;
      packed[offset + 2] = airportId(flight.departureCode);
      packed[offset + 3] = airportId(flight.arrivalCode);
    }
    const accepted = candidatePointer + candidateBytes;
    geography.flight_select_untracked(pointer, tracked.length, candidatePointer, candidates.length, accepted);
    return new Uint8Array(memory, accepted, candidates.length).slice();
  } finally {
    geography.free(pointer);
  }
}

export function exportSliceBounds(times: ArrayLike<number>, start: number, end: number): [number, number] {
  if (times.length > 0xffff_ffff) throw new RangeError("Export timestamps exceed WebAssembly address space");
  // The native binary search reads only the timestamps it compares.
  const previous = exportTimestamps;
  exportTimestamps = times;
  try {
    const result = geography.geo_export_slice(times.length, start, end);
    const view = new Float64Array(geography.memory.buffer, result, 2);
    return [view[0], view[1]];
  } finally {
    exportTimestamps = previous;
  }
}
