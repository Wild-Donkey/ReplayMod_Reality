import { applyFlightRoutes, fillTrajectoryColumns, samplePosition } from "../../shared/geography";
import { sortedBound } from "../../shared/sortedBounds";
import type { PointDataset } from "../../../../../../packages/data/src";
import type { FlightRouteSegment } from "../../features/map/flights";

export class TrajectoryBuffer {
  private static readonly cache = new WeakMap<PointDataset, TrajectoryBuffer>();
  readonly length: number;
  readonly positions: Float64Array;
  readonly timestamps: Float64Array;
  readonly altitudes: Float32Array;
  readonly distances: Float64Array;
  readonly headings: Float32Array;

  sample(time: number | null) {
    if (time === null || !Number.isFinite(time) || this.length === 0) return null;
    const right = Math.min(this.length - 1, sortedBound(this.timestamps, time));
    const left = Math.max(0, right - 1);
    const {position, fraction} = samplePosition(this.positions, this.timestamps, left, right, time);
    return {
      position,
      heading: this.headings[Math.min(left, this.headings.length - 1)] || 0,
      index: fraction < 0.5 ? left : right,
    };
  }

  private constructor(length: number, timestamps: Float64Array = new Float64Array(length), positions: Float64Array = new Float64Array(length * 2)) {
    this.length = length;
    this.positions = positions;
    this.timestamps = timestamps;
    this.altitudes = new Float32Array(length);
    this.distances = new Float64Array(length);
    this.headings = new Float32Array(length);
  }

  static fromPointDataset(dataset: PointDataset) {
    const cached = this.cache.get(dataset);
    if (cached) return cached;
    const length = Math.min(
      dataset.timelineTimestamps.length,
      dataset.timelineAltitudes.length,
      Math.floor(dataset.timelineCoordinates.length / 2),
    );
    const positions = dataset.timelineCoordinates instanceof Float64Array ? dataset.timelineCoordinates.subarray(0, length * 2) : undefined;
    const timestamps = dataset.timelineTimestamps instanceof Float64Array ? dataset.timelineTimestamps.subarray(0, length) : undefined;
    const buffer = new TrajectoryBuffer(length, timestamps, positions);
    for (let index = 0; index < length; index += 1) {
      const coordinateIndex = index * 2;
      if (!positions) {
        buffer.positions[coordinateIndex] = dataset.timelineCoordinates[coordinateIndex];
        buffer.positions[coordinateIndex + 1] = dataset.timelineCoordinates[coordinateIndex + 1];
      }
      if (!timestamps) buffer.timestamps[index] = dataset.timelineTimestamps[index];
      buffer.altitudes[index] = dataset.timelineAltitudes[index];
    }
    fillTrajectoryColumns(buffer.positions, buffer.distances, buffer.headings);
    this.cache.set(dataset, buffer);
    return buffer;
  }

  /**
   * 保留原时间轴，但把已确认飞行时段的位置改为风格化航线上的等距插值点。
   * 因此播放、拖动时间轴和共享游标都消费同一套替换后几何。
   */
  static fromPointDatasetWithFlightRoutes(dataset: PointDataset, segments: readonly FlightRouteSegment[]) {
    const base = this.fromPointDataset(dataset);
    if (!segments.length) return base;
    const buffer = new TrajectoryBuffer(base.length, base.timestamps);
    buffer.positions.set(base.positions);
    buffer.altitudes.set(base.altitudes);
    const prepared = [...segments]
      .filter(segment => segment.endTime > segment.startTime && segment.path.length > 1)
      .sort((a, b) => a.startTime - b.startTime);
    applyFlightRoutes(buffer.timestamps, buffer.positions, prepared);
    fillTrajectoryColumns(buffer.positions, buffer.distances, buffer.headings);
    return buffer;
  }
}
