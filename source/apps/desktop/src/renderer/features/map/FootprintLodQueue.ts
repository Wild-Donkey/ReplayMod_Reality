import type { FootprintLodResult, FootprintLodView } from "../../../shared/footprintLod";

/** One native calculation at a time. A newer camera supersedes any pending result. */
export class FootprintLodQueue {
  private pending?: { view: FootprintLodView; revision: number };
  private running = false;
  private stopped = false;
  private revision = 0;

  constructor(
    private readonly evaluate: (view: FootprintLodView) => Promise<FootprintLodResult>,
    private readonly publish: (result: FootprintLodResult) => void,
    private readonly failed: (error: unknown) => void,
  ) {}

  request(view: FootprintLodView) {
    if (this.stopped) return;
    this.pending = { view, revision: ++this.revision };
    if (!this.running) void this.drain();
  }

  invalidate() {
    this.revision++;
    this.pending = undefined;
  }

  dispose() {
    this.stopped = true;
    this.invalidate();
  }

  private async drain() {
    this.running = true;
    try {
      while (this.pending) {
        const {view, revision} = this.pending;
        this.pending = undefined;
        const result = await this.evaluate(view);
        if (revision === this.revision) this.publish(result);
      }
    } catch (error) {
      if (!this.stopped) {
        this.dispose();
        this.failed(error);
      }
    } finally {
      this.running = false;
    }
  }
}
