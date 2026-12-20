import { useEffect, useMemo } from "react";
import type { PointDataset } from "../../../../../../packages/data/src";
import type { TimelineMetricDataset, TimelineMetricQuery } from "../../../shared/timelineMetrics";

type Request = {
  query: TimelineMetricQuery;
  resolve: (values: Float64Array | undefined) => void;
  reject: (error: unknown) => void;
};

let nextSession = 0;
const sessions = new WeakMap<PointDataset, TimelineMetricClient>();
const column = (values: readonly number[] | Float64Array) => values instanceof Float64Array ? values : Float64Array.from(values);

export class TimelineMetricClient {
  private readonly queue = new Map<symbol, Request>();
  private active = false;
  private session?: number;
  private references = 0;

  constructor(private readonly dataset: PointDataset) {}

  retain() {
    this.references++;
    return () => {
      if (--this.references > 0) return;
      for (const request of this.queue.values()) request.resolve(undefined);
      this.queue.clear();
      if (this.session !== undefined) window.replaymod?.closeTimelineMetrics(this.session);
      this.session = undefined;
    };
  }

  request(key: symbol, query: TimelineMetricQuery): Promise<Float64Array | undefined> {
    if (!this.references) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      this.queue.get(key)?.resolve(undefined);
      this.queue.set(key, {query, resolve, reject});
      void this.drain();
    });
  }

  private async drain() {
    const desktop = window.replaymod;
    if (this.active) return;
    if (!desktop) {
      for (const request of this.queue.values()) request.reject(new Error("时间轴指标需要桌面应用"));
      this.queue.clear();
      return;
    }
    this.active = true;
    try {
      for (const [key, request] of this.queue) {
        this.queue.delete(key);
        const source = this.dataset;
        if (source.nativeDatasetId !== undefined) {
          try {
            const values = await desktop.queryDatasetTimeline(source.nativeDatasetId, request.query);
            request.resolve(this.references ? values : undefined);
          } catch (error) { request.reject(error); }
          continue;
        }
        let samples: TimelineMetricDataset | undefined;
        if (this.session === undefined) {
          const { footprintCoordinates, footprintTimestamps, photoTimestamps, processedMotion } = this.dataset;
          samples = { timestamps: column(footprintTimestamps), coordinates: column(footprintCoordinates),
            trajectory: {timestamps: column(source.timelineTimestamps), coordinates: column(source.timelineCoordinates)},
            photos: column(photoTimestamps), processed: processedMotion && {
              timestamps: column(processedMotion.footprintTimestamps), coordinates: column(processedMotion.footprintCoordinates),
              bounds: processedMotion.timeBounds,
            } };
          this.session = ++nextSession;
        }
        const id = this.session;
        try {
          const result = await desktop.queryTimelineMetrics(id, request.query, samples);
          request.resolve(this.session === id ? result : undefined);
        } catch (error) {
          if (this.session === id) {
            this.session = undefined;
            request.reject(error);
          } else request.resolve(undefined);
        }
      }
    } finally {
      this.active = false;
    }
  }
}

export function timelineMetricClientFor(dataset: PointDataset) {
  let existing = sessions.get(dataset);
  if (!existing) {
    existing = new TimelineMetricClient(dataset);
    sessions.set(dataset, existing);
  }
  return existing;
}

export function useTimelineMetricClient(dataset: PointDataset | null) {
  const client = useMemo(() => dataset && window.replaymod?.queryTimelineMetrics
    ? timelineMetricClientFor(dataset) : null, [dataset]);
  useEffect(() => client?.retain(), [client]);
  return client;
}
