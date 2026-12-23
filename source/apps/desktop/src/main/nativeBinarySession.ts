import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { assertCanStartChild, trackChild } from "../../../../packages/media/src/childProcesses";

export class NativeBinarySession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly output: AsyncIterator<Buffer>;
  private remaining: Buffer = Buffer.alloc(0);

  constructor(executable: string, command: string) {
    assertCanStartChild();
    this.child = trackChild(spawn(executable, [command], { windowsHide: true }));
    this.output = this.child.stdout[Symbol.asyncIterator]();
    this.child.stderr.resume();
    this.child.on("error", error => this.child.stdout.destroy(error));
    this.child.stdin.on("error", error => this.child.stdout.destroy(error));
    // The first read below surfaces stream failures to the caller.
    this.child.stdout.on("error", () => {});
  }

  write(values: Float64Array | Uint8Array) {
    this.child.stdin.write(Buffer.from(values.buffer, values.byteOffset, values.byteLength));
  }

  async read(size: number) {
    const result = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      if (!this.remaining.length) {
        const next = await this.output.next();
        if (next.done) throw new Error("Native binary session closed");
        this.remaining = next.value;
      }
      const count = this.remaining.copy(result, offset);
      offset += count;
      this.remaining = this.remaining.subarray(count);
    }
    return result;
  }

  close() {
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
  }

  async end() {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    await new Promise<void>(resolve => {
      this.child.once("close", () => resolve());
      this.child.stdin.end();
    });
  }
}
