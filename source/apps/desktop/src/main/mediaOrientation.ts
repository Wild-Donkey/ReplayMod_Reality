import { createHash } from "node:crypto";
import { extractDjiOrientation } from "../../../../packages/media/src/dji";
import type { MediaSource, OrientationSample } from "../../../../packages/media/src/types";
import type { MediaClockAdjustment } from "../shared/userArchive";
import type { ResourceCache } from "./storage/resourceCache";

export function mediaFileRevision(path: string, info: {size: number; mtimeMs: number; ino: number}) {
  return JSON.stringify([path, info.size, info.mtimeMs, info.ino]);
}

export function mediaClockResidual(records: readonly MediaClockAdjustment[] | undefined, size: number, containerTime?: number) {
  return records?.find(record => record.size === size && record.containerTime === containerTime)?.residualMs ?? 0;
}

export class MediaOrientation {
  private readonly pending = new Map<string, Promise<OrientationSample[]>>();

  constructor(private readonly cache: Pick<ResourceCache, "read" | "write">,
    private readonly resolveExecutable: () => string | Promise<string>,
    private readonly isClosing: () => boolean = () => false) {}

  get(source: MediaSource, revision: string): Promise<OrientationSample[]> {
    if (!source.isLikelyDji && !source.djiMetadataTrackIndexes.length) return Promise.resolve([]);
    const current = this.pending.get(revision);
    if (current) return current;
    const result = this.load(source, revision).catch((error: unknown) => {
      if (!this.isClosing()) {
        const failure = error as NodeJS.ErrnoException & {signal?: NodeJS.Signals};
        console.warn(`[media] DJI orientation unavailable for ${source.sourceName}`,
          failure?.signal ?? failure?.code ?? failure?.message ?? String(error));
      }
      return [];
    });
    this.pending.set(revision, result);
    void result.then(() => { if (this.pending.get(revision) === result) this.pending.delete(revision); });
    return result;
  }

  private async load(source: MediaSource, revision: string) {
    const key = createHash("sha256").update(`dji-orientation-v1:${revision}`).digest("hex");
    const cached = await this.cache.read<OrientationSample[]>("snapshots", key).catch(() => null);
    if (cached) return cached;
    if (this.isClosing()) return [];
    const executable = await this.resolveExecutable();
    if (this.isClosing()) return [];
    const samples = await extractDjiOrientation(source.sourcePath, executable, source.durationSeconds);
    if (!this.isClosing()) await this.cache.write("snapshots", key, samples).catch(console.warn);
    return samples;
  }
}
