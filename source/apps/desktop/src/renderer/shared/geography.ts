import { sortedBound } from "./sortedBounds";
import { decodeFootprintPaths } from "../../shared/footprintLod";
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
  geo_minimap_zoom(speed: number): number;
  geo_sample_trail(count: number, from: number, timestamp: number, longitude: number, latitude: number,
    zoom: number, bearing: number, center: number): number;
  geo_compile_footprint_paths(coordinates: number, times: number, count: number, output: number): number;
  geo_clip_trail(points: number, count: number, center: number, output: number): number;
  geo_trail_start(first: number, time: number, processed: number, count: number, from: number, to: number): number;
  geo_trail_duration(): number;
  geo_nearest_heading(time: number, leftTime: number, leftHeading: number, rightTime: number, rightHeading: number): number;
  geo_calibrated_heading(time: number, yaw: number, leftTime: number, leftOffset: number, rightTime: number, rightOffset: number): number;
  geo_transit_network_hull(points: number, count: number, output: number): number;
  geo_transit_network_fills_viewport(points: number, count: number, width: number, height: number): number;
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
let trajectoryTimestamps: ArrayLike<number> | undefined;
let trajectoryCoordinates: ArrayLike<number> | undefined;
const geography = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
  trajectory: {
    timestamp_at: (index: number) => trajectoryTimestamps![index >>> 0],
    coordinate_at: (index: number) => trajectoryCoordinates![index >>> 0],
  },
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
export const nearestHeadingSample = geography.geo_nearest_heading;
export const calibratedHeading = geography.geo_calibrated_heading;


export function compileFootprintPaths(coordinates: ArrayLike<number>, times: ArrayLike<number>) {
  const count = Math.min(times.length, Math.floor(coordinates.length / 2));
  if (count < 2) return [];
  // Each output point has two columns and every path header covers at least two points.
  const size = (count * 5 + Math.floor(count / 2)) * 8;
  if (size > 0xffff_ffff) throw new RangeError("Footprint exceeds WebAssembly address space");
  const pointer = geography.malloc(size) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate footprint columns");
  const timeOffset = pointer + count * 16;
  const outputOffset = timeOffset + count * 8;
  try {
    const memory = geography.memory.buffer;
    const positions = new Float64Array(memory, pointer, count * 2);
    const timestamps = new Float64Array(memory, timeOffset, count);
    if (coordinates.length === positions.length) positions.set(coordinates);
    else for (let i = 0; i < positions.length; i++) positions[i] = coordinates[i];
    if (times.length === count) timestamps.set(times);
    else for (let i = 0; i < count; i++) timestamps[i] = times[i];
    const length = geography.geo_compile_footprint_paths(pointer, timeOffset, count, outputOffset);
    return decodeFootprintPaths(new Float64Array(memory, outputOffset, length));
  } finally {
    geography.free(pointer);
  }
}

export type NetworkPoint = [number, number];

function withNetworkPoints<T>(points: readonly NetworkPoint[], storage: number,
  compute: (pointer: number, result: number) => T): T {
  const bytes = points.length * 16;
  if (bytes * storage > 0xffff_ffff) throw new RangeError("Transit network exceeds WebAssembly address space");
  const pointer = geography.malloc(bytes * storage) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate transit network coordinates");
  try {
    const input = new Float64Array(geography.memory.buffer, pointer, points.length * 2);
    for (let i = 0; i < points.length; i++) {
      input[i * 2] = points[i][0];
      input[i * 2 + 1] = points[i][1];
    }
    return compute(pointer, pointer + bytes);
  } finally {
    geography.free(pointer);
  }
}

export function networkHull(points: readonly NetworkPoint[]): NetworkPoint[] {
  if (points.length < 2) return [...points];
  return withNetworkPoints(points, 3, (pointer, output) => {
    const size = geography.geo_transit_network_hull(pointer, points.length, output);
    const boundary = new Float64Array(geography.memory.buffer, output, size * 2);
    return Array.from({length: size}, (_, i) => [boundary[i * 2], boundary[i * 2 + 1]]);
  });
}

export function networkFillsViewport(points: readonly NetworkPoint[], width: number, height: number): boolean {
  if (points.length < 2) return false;
  return withNetworkPoints(points, 1, pointer =>
    geography.geo_transit_network_fills_viewport(pointer, points.length, width, height) === 1);
}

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

export const minimapZoom = geography.geo_minimap_zoom;

export function minimapTrailPoints(dataset: {
  timelineCoordinates: ArrayLike<number>;
  timelineTimestamps: ArrayLike<number>;
  processedMotion?: Parameters<typeof trailStart>[2];
}, timestamp: number, longitude: number, latitude: number,
  projection?: {zoom: number; bearing: number; size: number}): TrailPoint[] {
  const {timelineCoordinates, timelineTimestamps, processedMotion} = dataset;
  const count = Math.min(timelineTimestamps.length, Math.floor(timelineCoordinates.length / 2));
  if (!count) return [];
  const from = trailStart(timelineTimestamps[0], timestamp, processedMotion);
  const previousTimestamps = trajectoryTimestamps;
  const previousCoordinates = trajectoryCoordinates;
  trajectoryTimestamps = timelineTimestamps;
  trajectoryCoordinates = timelineCoordinates;
  try {
    const pointer = geography.geo_sample_trail(count, from, timestamp, longitude, latitude,
      projection?.zoom ?? 0, projection?.bearing ?? 0, (projection?.size ?? 0) / 2);
    const [length] = new Float64Array(geography.memory.buffer, pointer, 1);
    const values = new Float64Array(geography.memory.buffer, pointer + 8, length * 3);
    return Array.from({length}, (_, i) => ({x: values[i * 3], y: values[i * 3 + 1], time: values[i * 3 + 2]}));
  } finally {
    trajectoryTimestamps = previousTimestamps;
    trajectoryCoordinates = previousCoordinates;
  }
}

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
  const previous = trajectoryTimestamps;
  trajectoryTimestamps = times;
  try {
    const result = geography.geo_export_slice(times.length, start, end);
    const view = new Float64Array(geography.memory.buffer, result, 2);
    return [view[0], view[1]];
  } finally {
    trajectoryTimestamps = previous;
  }
}
