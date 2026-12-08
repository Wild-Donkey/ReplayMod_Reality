import { parentPort, workerData } from "node:worker_threads";
import { stopChildren } from "../../../../packages/media/src/childProcesses";
import type { MotionPoint } from "../../../../packages/media/src/gps-motion";
import type { OrientationSample } from "../../../../packages/media/src/types";
import type { PackedMotionGpsResult } from "../shared/motionGpsWire";
import { fitNativeTrajectory } from "./nativeTrajectoryFit";
import type { NativeJobProgress } from "./nativeBinaryJob";

export type TrajectoryWorkerInput = {
  samples: readonly OrientationSample[];
  points: readonly MotionPoint[];
  start: number;
  end: number;
  sampleRateHz?: number;
};
export type TrajectoryWorkerOutput = {result: PackedMotionGpsResult} | {error: string} | {progress: NativeJobProgress};

const port = parentPort;
const executable = workerData as string;
let shuttingDown = false;
let active: AbortController | undefined;
port?.on("message", async (input: TrajectoryWorkerInput | {shutdown: true} | {cancel: true}) => {
  if (shuttingDown) return;
  if ("cancel" in input) {
    active?.abort();
    return;
  }
  if ("shutdown" in input) {
    shuttingDown = true;
    active?.abort();
    try { await stopChildren(); }
    finally { port.close(); }
    return;
  }
  const controller = new AbortController();
  active = controller;
  try {
    controller.signal.throwIfAborted();
    const packed = await fitNativeTrajectory(executable, input.samples, input.points, input.start, input.end,
      input.sampleRateHz, controller.signal, progress => port.postMessage({progress} satisfies TrajectoryWorkerOutput));
    if (shuttingDown) return;
    controller.signal.throwIfAborted();
    port.postMessage({result: packed} satisfies TrajectoryWorkerOutput, [packed.pointData.buffer, packed.altitudePresent.buffer]);
  } catch (error) {
    if (!shuttingDown) port.postMessage({error: error instanceof Error ? error.message : String(error)} satisfies TrajectoryWorkerOutput);
  } finally {
    active = undefined;
  }
});
