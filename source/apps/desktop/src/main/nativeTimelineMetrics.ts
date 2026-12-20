import { NativeBinarySession } from "./nativeBinarySession";
import { frameMetricStride, timelineMetricOperations, timelineQueryTimes, type TimelineMetricDataset, type TimelineMetricQuery, type TimelineMetricSamples } from "../shared/timelineMetrics";

const maximumPoints = 20_000_000;
const validColumn = (values: Float64Array) => values instanceof Float64Array && values.length <= maximumPoints;
const validSamples = (samples: TimelineMetricSamples) => samples && validColumn(samples.timestamps) &&
  samples.coordinates instanceof Float64Array && samples.coordinates.length === samples.timestamps.length * 2;

export class NativeTimelineMetrics {
  private readonly session: NativeBinarySession;
  private busy = false;

  constructor(executable: string, dataset: TimelineMetricDataset) {
    const { processed, photos, trajectory } = dataset;
    if (!validSamples(dataset) || !validColumn(photos) || (trajectory && !validSamples(trajectory)) ||
        (processed && (!validSamples(processed) || !Array.isArray(processed.bounds) || processed.bounds.length !== 2 ||
        !processed.bounds.every(Number.isFinite) || processed.bounds[1] < processed.bounds[0]))) {
      throw new Error("Invalid native timeline samples");
    }
    this.session = new NativeBinarySession(executable, "--timeline-metrics");
    this.session.write(Float64Array.of(trajectory ? 2 : 1, dataset.timestamps.length, processed?.timestamps.length ?? 0,
      photos.length, processed?.bounds[0] ?? NaN, processed?.bounds[1] ?? NaN));
    this.session.write(dataset.timestamps);
    this.session.write(dataset.coordinates);
    if (processed) {
      this.session.write(processed.timestamps);
      this.session.write(processed.coordinates);
    }
    this.session.write(photos);
    if (trajectory) {
      this.session.write(Float64Array.of(trajectory.timestamps.length));
      this.session.write(trajectory.timestamps);
      this.session.write(trajectory.coordinates);
    }
  }

  async query(query: TimelineMetricQuery): Promise<Float64Array> {
    const { operation, start, end, count, bandwidth } = query;
    const times = timelineQueryTimes(query);
    const opcode = timelineMetricOperations.indexOf(operation);
    const stride = frameMetricStride(operation);
    const pixels = operation === "footprintPixels" || operation === "photoPixels";
    const explicitTimes = operation === "coverage" || stride > 0;
    if (opcode < 0 || !Number.isFinite(start) || !Number.isFinite(end) || end < start ||
        !Number.isSafeInteger(count) || count < (pixels ? 1 : 0) || count > 1_000_000 ||
        (explicitTimes && (!(times instanceof Float64Array) || times.length !== count))) {
      throw new Error("Invalid native timeline query");
    }
    if (this.busy) throw new Error("Native timeline calculation already running");
    this.busy = true;
    const timer = setTimeout(() => this.close(), 10_000).unref();
    try {
      this.session.write(Float64Array.of(opcode, start, end, count, bandwidth ?? 0));
      if (explicitTimes) this.session.write(times!);
      const length = stride ? count * stride : pixels || explicitTimes ? count : count + 1;
      const result = await this.session.read(length * 8);
      return new Float64Array(result.buffer, result.byteOffset, length);
    } finally {
      clearTimeout(timer);
      this.busy = false;
    }
  }

  close() {
    this.session.close();
  }
}
