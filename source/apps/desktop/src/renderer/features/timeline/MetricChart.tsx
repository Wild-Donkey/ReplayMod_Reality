import { useDeferredValue, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { PointDataset, TimeBounds } from "../../../../../../packages/data/src";
import { TrajectoryBuffer } from "../../render-engine/buffers/TrajectoryBuffer";
import type { ReplayMetricSeries } from "../../render-engine/MetricSeries";
import { MetricCanvasFallback } from "../../render-engine/MetricCanvasFallback";
import { useReplayVisual } from "../../render-engine/useReplayVisual";
import type { ReplayScene } from "../../render-engine/ReplayScene";
import type { TimelineMetricsSettings } from "./metrics";
import { useTimelineMetricClient } from "./TimelineMetricClient";

export function MetricChart({ scene, dataset, viewRange: requestedRange, metrics, axisContainer }: {
  scene: ReplayScene; dataset: PointDataset | null; viewRange: TimeBounds | null; metrics: TimelineMetricsSettings; axisContainer: RefObject<HTMLDivElement | null>;
}) {
  const [width, setWidth] = useState(0);
  const [hover, setHover] = useState<{ x: number; y: number; time: number; value: number | null } | null>(null);
  const element = useRef<HTMLDivElement>(null);
  const viewRange = useDeferredValue(requestedRange);
  const engineVisual = useReplayVisual(scene, "timeline");
  const density = metrics.mode === "density";
  const client = useTimelineMetricClient(dataset);
  const curveKey = useRef(Symbol()), hoverKey = useRef(Symbol()), hoverRevision = useRef(0);
  const [computed, setComputed] = useState<{ dataset: PointDataset; density: boolean; start: number; end: number; values: Float64Array } | null>(null);
  const start = viewRange?.[0], end = viewRange?.[1];
  const count = Math.max(2, Math.min(8192, Math.ceil(width * 2)));
  const bandwidth = (metrics.densitySmoothingSeconds ?? 60) * 1000;
  useEffect(() => {
    if (!client || !dataset || start === undefined || end === undefined || end <= start) return;
    let current = true;
    void client.request(curveKey.current, {operation: density ? "density" : "speed", start, end, count, bandwidth})
      .then(values => {
        if (current && values) setComputed({dataset, density, start, end, values});
      }).catch(error => { if (current) console.error("Timeline metric calculation failed", error); });
    return () => { current = false; };
  }, [client, dataset, density, start, end, count, bandwidth]);
  useEffect(() => {
    if (!element.current) return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(entry.contentRect.width);
    });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  const curve = computed?.dataset === dataset && computed?.density === density ? computed : null;
  const plot = useMemo(() => {
    if (!dataset || !curve || curve.end <= curve.start) return null;
    const { start: plotStart, end: plotEnd, values } = curve;
    const samples = values.length - 1;
    let minimum = Infinity;
    let maximum = -Infinity;
    values.forEach(value => {
      if (Number.isFinite(value)) { minimum = Math.min(minimum, value); maximum = Math.max(maximum, value); }
    });
    const range = minimum !== Infinity ? [density ? 0 : minimum, maximum] : null;
    const flat = range && range[0] === range[1];
    const yDomain: readonly [number, number] = range ? [range[0] - (flat ? 0.5 : 0), range[1] + (flat ? 0.5 : 0)] : [0, 1];
    const series: ReplayMetricSeries = {
      id: "timeline-metric", space: "timeline", sourceTrajectory: TrajectoryBuffer.fromPointDataset(dataset),
      color: density ? [201, 154, 255, 255] : [115, 200, 255, 255], lineWidth: 1.5, areaOpacity: 0.1,
      x: Float64Array.from(values, (_, index) => density
        ? plotStart + index / samples * (plotEnd - plotStart)
        : plotStart + index * ((plotEnd - plotStart) / samples)),
      values, xDomain: [plotStart, plotEnd], yDomain,
    };
    return {series, axisRange: range ? yDomain : null};
  }, [dataset, density, curve]);
  useEffect(() => {
    hoverRevision.current++;
    setHover(null);
    if (plot) return scene.registerMetricSeries("timeline", plot.series);
  }, [plot, scene]);
  const axisRange = plot?.axisRange;
  return <>
    {axisContainer.current && axisRange && createPortal(<>
      {[1, 0.5, 0].map(fraction => {
        const value = axisRange[0] + fraction * (axisRange[1] - axisRange[0]);
        return <span key={fraction} style={{ position: "absolute", right: 6, top: `${(1 - fraction) * 100}%`, transform: fraction === 1 ? undefined : fraction === 0 ? "translateY(-100%)" : "translateY(-50%)", color: "#aebdcb", fontSize: 9, whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>{Number(value.toPrecision(3))} {density ? "点/分钟" : "km/h"}</span>;
      })}
    </>, axisContainer.current)}
    <div ref={element} className="timeline-metric-plot"
      onPointerMove={event => {
        if (!client || !plot) return;
        const rect = event.currentTarget.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)));
        const picked = scene.picking.pick({viewId: "timeline", target: "metric", x: event.clientX, y: event.clientY, radius: 5});
        const [plotStart, plotEnd] = plot.series.xDomain;
        const time = picked?.timestamp ?? plotStart + ratio * (plotEnd - plotStart);
        const x = event.clientX, revision = ++hoverRevision.current;
        void client.request(hoverKey.current, {
          operation: density ? "density" : "speed", start: time, end: time, count: 0, bandwidth,
        }).then(values => {
          if (!values || revision !== hoverRevision.current) return;
          setHover({x, y: rect.top, time, value: Number.isFinite(values[0]) ? values[0] : null});
        }).catch(error => console.error("Timeline metric query failed", error));
      }}
      onPointerLeave={() => { hoverRevision.current++; setHover(null); }}
      style={{ position: "absolute", inset: 0, overflow: "hidden" }}>
      {axisRange && <div className="timeline-metric-grid" aria-hidden="true" />}
      {!engineVisual && plot && <MetricCanvasFallback series={plot.series} />}
    </div>
    {hover && dataset && viewRange && <>
      <div style={{ position: "absolute", top: 0, height: "100%", left: `${(hover.time - viewRange[0]) / (viewRange[1] - viewRange[0]) * 100}%`, borderLeft: "1px dashed #d3dfeb", pointerEvents: "none", zIndex: 3 }} />
      {createPortal(<div role="tooltip" style={{
        position: "fixed", left: Math.max(8, Math.min(window.innerWidth - 280, hover.x + 12)),
        top: Math.max(8, hover.y - 66), zIndex: 10000, pointerEvents: "none",
        padding: "7px 10px", border: "1px solid #566575", borderRadius: 4,
        background: "#18202af5", color: "#edf4ff", fontSize: 11, lineHeight: "18px", fontVariantNumeric: "tabular-nums",
      }}>
        <div>{new Date(hover.time).toLocaleString("zh-CN", { hour12: false })}.{String(Math.floor(hover.time) % 1000).padStart(3, "0")}</div>
        <div>{density ? "时间密度" : "速度"}：{hover.value === null ? "无定位数据" : `${hover.value.toLocaleString("zh-CN", { maximumFractionDigits: 4 })} ${density ? "点/分钟" : "km/h"}`}</div>
      </div>, document.body)}
    </>}
  </>;
}
