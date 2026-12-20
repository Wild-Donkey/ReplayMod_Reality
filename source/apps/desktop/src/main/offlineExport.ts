import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, rename, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RawVideoEncoder, type VideoCompositeInput } from "../../../../packages/media/src/raw-video";
import { OfflineFramePlan, type OfflineExportOptions, type OfflineExportSegment } from "../shared/overlayExport";

interface Session {
  readonly owner: number;
  readonly plan: OfflineFramePlan;
  readonly destination: string;
  readonly encoderPath: string;
  readonly paths: string[];
  readonly estimate: boolean;
  readonly replaceSelectedFile: boolean;
  readonly composite?: Omit<VideoCompositeInput, "durationSeconds">;
  segment: number;
  frames: number;
  busy: boolean;
  cancelled: boolean;
  encoder: RawVideoEncoder | null;
  temporary: string | null;
}

export async function publishCompletedVideo(temporary: string, destination: string, signal?: AbortSignal, replace = false) {
  if (replace) {
    signal?.throwIfAborted();
    // Export temporaries live beside the destination. Replace it in one rename.
    await rename(temporary, destination);
    return destination;
  }
  const extension = path.extname(destination);
  const base = destination.slice(0, destination.length - extension.length);
  for (let collision = 0; ; collision++) {
    signal?.throwIfAborted();
    const selected = collision ? `${base} (${collision})${extension}` : destination;
    try {
      try { await link(temporary, selected); }
      catch (error) {
        if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        await copyFile(temporary, selected, constants.COPYFILE_EXCL);
      }
      if (signal?.aborted) {
        await unlink(selected).catch(() => {});
        signal.throwIfAborted();
      }
      return selected;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || collision >= 9999) throw error;
    }
  }
}
export class OfflineExportManager {
  private readonly sessions = new Map<string, Session>();
  private readonly cancellations = new Map<string, Promise<void>>();
  private readonly operations = new Set<Promise<unknown>>();
  get active() { return this.sessions.size > 0; }
  beginEstimate(owner: number, options: OfflineExportOptions, encoderPath: string, composite?: Session["composite"]) {
    return this.begin(owner, options, path.join(tmpdir(), "replay-estimate"), encoderPath, true, composite);
  }
  begin(owner: number, options: OfflineExportOptions, destination: string, encoderPath: string, estimate = false,
    composite?: Session["composite"], replaceSelectedFile = false) {
    if ([...this.sessions.values()].some(session => session.owner === owner)) throw new Error("An export is already running");
    const plan = new OfflineFramePlan(options), id = randomUUID();
    if (estimate && (plan.segmentCount !== 1 || plan.totalFrames > 120 || options.crf === undefined)) throw new Error("Invalid export estimate sample");
    if (composite && plan.segmentCount !== 1) throw new Error("Composite export requires a single file");
    this.sessions.set(id, {owner, plan, destination, encoderPath, paths: [], estimate, composite, replaceSelectedFile,
      segment: 0, frames: 0, busy: false, cancelled: false, encoder: null, temporary: null});
    return {id, segmentCount: plan.segmentCount, hardware: composite?.hardware};
  }
  write(owner: number, id: string, segment: number, index: number, rgba: Uint8Array) {
    return this.track(this.writeFrame(owner, id, segment, index, rgba));
  }
  private async writeFrame(owner: number, id: string, segment: number, index: number, rgba: Uint8Array) {
    const session = this.get(owner, id);
    if (session.busy || segment !== session.segment || index !== session.frames) throw new Error("Export frames must be submitted sequentially");
    session.plan.frame(segment, index);
    const inputWidth = session.composite?.overlayAtlas?.width ?? session.plan.options.width;
    const inputHeight = session.composite?.overlayAtlas?.height ?? session.composite?.overlayHeight ?? session.plan.options.height - (session.composite?.overlayTop ?? 0);
    if (!ArrayBuffer.isView(rgba) || rgba.BYTES_PER_ELEMENT !== 1 || rgba.byteLength !== inputWidth * inputHeight * 4) throw new Error("Invalid RGBA frame size");
    session.busy = true;
    try {
      if (!session.encoder) {
        const extension = session.composite ? "mp4" : "webm";
        session.temporary = path.join(path.dirname(session.destination), `.${path.basename(session.destination)}.${id}.${segment}.part.${extension}`);
        const composite = session.composite && {...session.composite, durationSeconds: session.plan.totalFrames / session.plan.options.fps};
        session.encoder = new RawVideoEncoder({...session.plan.options, encoder: session.encoderPath, output: session.temporary, composite});
      }
      await session.encoder.write(rgba);
      if (session.cancelled) throw new Error("Export was cancelled");
      session.frames++;
    } catch (error) { await this.cancel(owner, id); throw error; }
    finally { session.busy = false; }
  }
  finishSegment(owner: number, id: string, segment: number) {
    return this.track(this.saveSegment(owner, id, segment));
  }
  private async saveSegment(owner: number, id: string, segment: number): Promise<OfflineExportSegment> {
    const session = this.get(owner, id);
    if (session.busy || segment !== session.segment || session.frames !== session.plan.segmentFrames(segment) || !session.encoder || !session.temporary) throw new Error("Export segment is incomplete");
    session.busy = true;
    try {
      await session.encoder.finish();
      if (session.cancelled) throw new Error("Export was cancelled");
      if (session.estimate) {
        const {size: sampleBytes} = await stat(session.temporary);
        await unlink(session.temporary);
        if (session.cancelled) throw new Error("Export was cancelled");
        const frames = session.frames;
        session.segment++; session.frames = 0; session.encoder = null; session.temporary = null;
        return {path: "", frames, sampleBytes};
      }
      const extension = path.extname(session.destination), base = session.destination.slice(0, session.destination.length - extension.length);
      const outputExtension = session.composite ? "mp4" : "webm";
      const suffix = session.plan.segmentCount > 1 ? `-${String(segment + 1).padStart(3, "0")}-of-${session.plan.segmentCount}` : "";
      const target = `${base}${suffix}${extension.toLowerCase() === `.${outputExtension}` ? extension : `.${outputExtension}`}`;
      const replace = session.replaceSelectedFile && target === session.destination;
      const destination = await publishCompletedVideo(session.temporary, target, undefined, replace);
      if (!replace) {
        await unlink(session.temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
        if (session.cancelled) { await unlink(destination).catch(() => {}); throw new Error("Export was cancelled"); }
      }
      const result = {path: destination, frames: session.frames};
      session.paths.push(destination); session.segment++; session.frames = 0; session.encoder = null; session.temporary = null;
      return result;
    } catch (error) { await this.cancel(owner, id); throw error; }
    finally { session.busy = false; }
  }
  complete(owner: number, id: string) {
    const session = this.get(owner, id);
    if (session.busy || session.encoder || session.segment !== session.plan.segmentCount) throw new Error("Export is incomplete");
    this.sessions.delete(id);
    return [...session.paths];
  }
  async cancel(owner: number, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner) return;
    session.cancelled = true;
    this.sessions.delete(id);
    const cancellation = this.removePartialExport(session);
    this.cancellations.set(id, cancellation);
    try { await cancellation; }
    finally { this.cancellations.delete(id); }
  }
  private async removePartialExport(session: Session) {
    await session.encoder?.cancel();
    if (session.temporary) await unlink(session.temporary).catch(() => {});
  }
  async cancelOwner(owner: number) { await Promise.all([...this.sessions].filter(([, session]) => session.owner === owner).map(([id]) => this.cancel(owner, id))); }
  async cancelAll() {
    const pending = [...this.operations, ...this.cancellations.values()];
    for (const [id, session] of this.sessions) pending.push(this.cancel(session.owner, id));
    await Promise.allSettled(pending);
  }
  private track<T>(operation: Promise<T>) {
    this.operations.add(operation);
    return operation.finally(() => this.operations.delete(operation));
  }
  private get(owner: number, id: string) {
    const session = this.sessions.get(id);
    if (!session || session.owner !== owner || session.cancelled) throw new Error("Unknown export session");
    return session;
  }
}
