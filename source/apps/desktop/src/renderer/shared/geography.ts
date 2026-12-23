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
  geo_sample_trail(count: number, from: number, timestamp: number, longitude: number, latitude: number,
    zoom: number, bearing: number, center: number): number;
  geo_footprint_ranges(count: number, intervals: number, intervalCount: number, output: number): number;
  geo_compile_footprint_paths(coordinates: number, times: number, count: number, output: number): number;
  geo_clip_trail(points: number, count: number, center: number, output: number): number;
  geo_trail_start(first: number, time: number, processed: number, count: number, from: number, to: number): number;
  geo_trail_duration(): number;
  geo_nearest_heading(time: number, leftTime: number, leftHeading: number, rightTime: number, rightHeading: number): number;
  geo_heading_anchors(gps: number, coordinates: number, count: number, times: number, headings: number,
    headingCount: number, start: number, output: number): number;
  geo_calibrated_heading(time: number, yaw: number, leftTime: number, leftOffset: number, rightTime: number, rightOffset: number): number;
  geo_terrain_exposure_settings(): number;
  geo_terrain_window(bins: number, minimum: number, maximum: number, anchorLow: number): number;
  geo_terrain_luminance(height: number, black: number, white: number, headroom: number, ocean: number): number;
  geo_transit_station_points(input: number, size: number, outputSize: number): number;
  geo_transit_entrance_points(input: number, size: number, outputSize: number): number;
  geo_transit_network_hull(points: number, count: number, output: number): number;
  geo_transit_network_fills_viewport(points: number, count: number, width: number, height: number): number;
  geo_sample_position(lonA: number, latA: number, lonB: number, latB: number, timeA: number, timeB: number, timestamp: number): number;
  geo_replay_frame(count: number, time: number, speed: number, mapSpeed: number, course: number, heading: number): number;
  geo_apply_routes(timestamps: number, positions: number, length: number, routes: number, routeCount: number, coordinates: number, lengths: number): void;
  geo_trajectory_columns(positions: number, length: number, distances: number, headings: number): void;
  geo_distance(lonA: number, latA: number, lonB: number, latB: number): number;
  geo_bearing(lonA: number, latA: number, lonB: number, latB: number): number;
  geo_longitude_delta(longitude: number, reference: number): number;
};

const bytes = Uint8Array.from(atob(geographyWasm), character => character.charCodeAt(0));
let trajectoryTimestamps: ArrayLike<number> | undefined;
let trajectoryCoordinates: ArrayLike<number> | undefined;
let trajectoryAltitudes: ArrayLike<number> | undefined;
// libc++ links file operations for its error-reporting paths. The geometry module owns no file descriptors.
const wasiBadFileDescriptor = () => 8;
const geography = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
  wasi_snapshot_preview1: {
    fd_close: wasiBadFileDescriptor,
    fd_seek: wasiBadFileDescriptor,
    fd_write: wasiBadFileDescriptor,
  },
  trajectory: {
    timestamp_at: (index: number) => trajectoryTimestamps![index >>> 0],
    coordinate_at: (index: number) => trajectoryCoordinates![index >>> 0],
    altitude_at: (index: number) => trajectoryAltitudes![index >>> 0],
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


export function headingAnchors(gps: ArrayLike<number>, coordinates: ArrayLike<number>,
  times: Float64Array, headings: Float64Array, start: number) {
  if (gps.length < 2 || coordinates.length !== 2 * gps.length || !times.length || times.length !== headings.length) return [];
  const capacity = Math.floor((gps.length - 1) / 3) * 2;
  if (!capacity) return [];
  const size = (gps.length + coordinates.length + times.length + headings.length + capacity) * 8;
  if (size > 0xffff_ffff) throw new RangeError("Heading columns exceed WebAssembly address space");
  const pointer = geography.malloc(size) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate heading columns");
  try {
    const memory = geography.memory.buffer;
    let offset = pointer;
    const store = (column: ArrayLike<number>) => {
      const address = offset;
      new Float64Array(memory, address, column.length).set(column);
      offset += column.length * 8;
      return address;
    };
    const gpsAddress = store(gps), coordinateAddress = store(coordinates);
    const timeAddress = store(times), headingAddress = store(headings);
    const count = geography.geo_heading_anchors(gpsAddress, coordinateAddress, gps.length, timeAddress, headingAddress, times.length, start, offset);
    const anchors = new Float64Array(memory, offset, count * 2);
    return Array.from({length: count}, (_, index) => ({time: anchors[index * 2], offset: anchors[index * 2 + 1]}));
  } finally {
    geography.free(pointer);
  }
}

export function excludeFootprintIntervals(coordinates: readonly number[] | Float64Array,
  timestamps: readonly number[] | Float64Array, intervals: readonly (readonly [number, number])[]) {
  if (!intervals.length) return {coordinates, timestamps};
  const count = Math.min(timestamps.length, Math.floor(coordinates.length / 2));
  const size = (intervals.length * 4 + 2) * 8;
  if (size > 0xffff_ffff) throw new RangeError("Footprint intervals exceed WebAssembly address space");
  const pointer = geography.malloc(size) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate footprint intervals");
  trajectoryTimestamps = timestamps;
  try {
    const input = new Float64Array(geography.memory.buffer, pointer, intervals.length * 2);
    intervals.forEach(([start, end], index) => {
      input[2 * index] = start;
      input[2 * index + 1] = end;
    });
    const output = pointer + input.byteLength;
    const length = geography.geo_footprint_ranges(count, pointer, intervals.length, output);
    const ranges = new Float64Array(geography.memory.buffer, output, length);
    let kept = 0;
    for (let i = 0; i < ranges.length; i += 2) kept += ranges[i + 1] - ranges[i];
    if (kept === timestamps.length && kept * 2 === coordinates.length) return {coordinates, timestamps};
    const positions = new Float64Array(kept * 2);
    const times = new Float64Array(kept);
    const copy = (target: Float64Array, source: readonly number[] | Float64Array, first: number, last: number, offset: number) => {
      if (source instanceof Float64Array) target.set(source.subarray(first, last), offset);
      else for (let i = first; i < last; i++) target[offset + i - first] = source[i];
    };
    let offset = 0;
    for (let i = 0; i < ranges.length; i += 2) {
      const first = ranges[i], last = ranges[i + 1];
      copy(times, timestamps, first, last, offset);
      copy(positions, coordinates, first * 2, last * 2, offset * 2);
      offset += last - first;
    }
    return {coordinates: positions, timestamps: times};
  } finally {
    trajectoryTimestamps = undefined;
    geography.free(pointer);
  }
}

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

export const terrainExposureSettings = Array.from(new Float64Array(geography.memory.buffer,
  geography.geo_terrain_exposure_settings(), 6));

export function terrainToneWindow(bins: Uint32Array, minimum: number, maximum: number, anchorLow: boolean): [number, number] | null {
  const [count] = terrainExposureSettings;
  const pointer = geography.malloc(count * 4) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate terrain histogram");
  try {
    const histogram = new Uint32Array(geography.memory.buffer, pointer, count);
    histogram.fill(0);
    histogram.set(bins.subarray(0, count));
    const output = geography.geo_terrain_window(pointer, minimum, maximum, Number(anchorLow));
    if (!output) return null;
    const [black, white] = new Float64Array(geography.memory.buffer, output, 2);
    return [black, white];
  } finally {
    geography.free(pointer);
  }
}

export const terrainLuminance = geography.geo_terrain_luminance;

export function transitStationGeojson(input: string): string {
  return transitGeojson(input, geography.geo_transit_station_points);
}

export function transitEntranceGeojson(input: string): string {
  return transitGeojson(input, geography.geo_transit_entrance_points);
}

function transitGeojson(input: string, compute: (input: number, size: number, outputSize: number) => number): string {
  const encoded = new TextEncoder().encode(input);
  if (encoded.length > 0xffff_fffb) throw new RangeError("Transit features exceed WebAssembly address space");
  const pointer = geography.malloc(4 + encoded.length) >>> 0;
  if (!pointer) throw new RangeError("Could not allocate transit features");
  let output = 0;
  try {
    new Uint8Array(geography.memory.buffer, pointer + 4, encoded.length).set(encoded);
    output = compute(pointer + 4, encoded.length, pointer) >>> 0;
    if (!output) throw new RangeError("Could not allocate transit points");
    const memory = geography.memory.buffer;
    const size = new DataView(memory).getUint32(pointer, true);
    return new TextDecoder().decode(new Uint8Array(memory, output, size));
  } finally {
    geography.free(output);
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

export function sampleReplayFrame(coordinates: ArrayLike<number>, timestamps: ArrayLike<number>,
  altitudes: ArrayLike<number>, timestamp: number, speed: number, mapSpeed: number, course: number, heading: number) {
  const count = Math.min(timestamps.length, Math.floor(coordinates.length / 2), altitudes.length);
  trajectoryCoordinates = coordinates;
  trajectoryTimestamps = timestamps;
  trajectoryAltitudes = altitudes;
  try {
    const pointer = geography.geo_replay_frame(count, timestamp, speed, mapSpeed, course, heading);
    const [longitude, latitude, measured, altitude, grade, zoom, mapCourse, bearing] =
      new Float64Array(geography.memory.buffer, pointer, 8);
    return {longitude, latitude, speed: measured, altitude, grade, zoom, course: mapCourse, bearing};
  } finally {
    trajectoryCoordinates = trajectoryTimestamps = trajectoryAltitudes = undefined;
  }
}

export const MINIMAP_TRAIL_MILLISECONDS = geography.geo_trail_duration();
export interface TrailPoint {x: number; y: number; time: number}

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
