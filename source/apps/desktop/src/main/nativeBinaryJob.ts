import { spawn } from "node:child_process";
import { assertCanStartChild, trackChild } from "../../../../packages/media/src/childProcesses";

export interface NativeJobProgress {
  readonly completed: number;
  readonly total: number;
}

export function runNativeBinaryJob(executable: string, command: string, input: Buffer | string | readonly Buffer[], options: {
  maxBytes: number;
  exactBytes?: number;
  signal?: AbortSignal;
  onProgress?: (progress: NativeJobProgress) => void;
}): Promise<Buffer> {
  assertCanStartChild();
  options.signal?.throwIfAborted();
  const output = options.exactBytes === undefined ? undefined : Buffer.allocUnsafe(options.exactBytes);
  const child = trackChild(spawn(executable, [command], {
    stdio: ["pipe", "pipe", "pipe"], windowsHide: true, killSignal: "SIGKILL",
    signal: options.signal,
  }));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let failure: Error | undefined;
    const fail = (error: Error) => {
      failure ??= error;
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const deadline = setTimeout(() => fail(new Error(`Native job ${command} timed out`)), 60_000).unref();
    child.on("error", fail);
    child.stdout.on("error", fail);
    child.stderr.on("error", fail);
    if (options.onProgress) {
      const report = options.onProgress;
      let pending = "", completed = 0, total = 0;
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (failure || options.signal?.aborted) return;
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        if (pending.length > 128) return fail(new Error(`Native job ${command} exceeded the progress frame limit`));
        for (const line of lines) {
          if (options.signal?.aborted) break;
          const match = /^progress (\d{1,5}) (\d{1,5})\r?$/.exec(line);
          if (!match) continue;
          const next = Number(match[1]), expected = Number(match[2]);
          if (next <= completed || next > expected || (total && total !== expected)) continue;
          completed = next;
          total = expected;
          try { report({ completed, total }); }
          catch (error) {
            fail(error instanceof Error ? error : new Error(String(error)));
            break;
          }
        }
      });
    } else child.stderr.resume();
    // A process may exit before reading all input. Its exit status is authoritative.
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE" && error.code !== "ERR_STREAM_DESTROYED") fail(error);
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      if (received + chunk.length > options.maxBytes) {
        fail(new Error(`Native job ${command} exceeded the protocol limit`));
        return;
      }
      if (output) chunk.copy(output, received);
      else chunks.push(chunk);
      received += chunk.length;
    });
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      if (failure) reject(failure);
      else if (code === 0 && (output === undefined || received === output.length)) resolve(output ?? Buffer.concat(chunks, received));
      else reject(new Error(`Native job ${command} exited (${signal ?? code}, ${received} bytes)`));
    });
    if (typeof input === "string" || Buffer.isBuffer(input)) {
      child.stdin.end(input);
    } else {
      for (const part of input) child.stdin.write(part);
      child.stdin.end();
    }
  });
}
