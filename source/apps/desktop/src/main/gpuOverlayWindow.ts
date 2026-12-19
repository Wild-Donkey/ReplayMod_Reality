import {BrowserWindow, type OffscreenSharedTexture, type Event, type WebContentsPaintEventParams} from "electron";
import path from "node:path";

export function gpuOverlayTop(height: number, showMap: boolean) {
  // Leave room above the compass text or, for instruments alone, the text shadows.
  return Math.floor(height * (showMap ? 640 : 860) / 1080);
}

export class GpuOverlayWindow {
  readonly window: BrowserWindow;
  readonly timings = {rendererCommandMs: 0, paintWaitMs: 0, capturedFrames: 0, skippedFrames: 0, reusedFrames: 0, paintRestarts: 0};
  private receive?: (texture: OffscreenSharedTexture) => void;
  private readonly renderer = new AbortController();
  private renderingStarted = false;

  constructor(private readonly width: number, private readonly height: number) {
    this.window = new BrowserWindow({
      width, height, useContentSize: true, show: false, transparent: true,
      webPreferences: {preload: path.join(__dirname, "preload.js"), sandbox: true,
        backgroundThrottling: false, offscreen: {useSharedTexture: true}},
    });
    const [actualWidth, actualHeight] = this.window.getContentSize();
    if (actualWidth !== width || actualHeight !== height) this.window.setContentSize(width, height);
    this.window.webContents.on("paint", this.onPaint);
    this.window.webContents.on("did-start-navigation", event => {
      if (this.renderingStarted && event.isMainFrame && !event.isSameDocument) {
        this.renderer.abort(new Error("导出期间离屏页面重新加载"));
      }
    });
    this.window.webContents.on("render-process-gone", (_event, details) => {
      this.renderer.abort(new Error(`离屏渲染进程已退出（${details.reason}, ${details.exitCode}）`));
    });
    this.window.webContents.on("destroyed", () => {
      this.renderer.abort(new Error("离屏导出窗口已关闭"));
    });
    // The native encoder assigns output timestamps. Capture runs on demand.
    this.window.webContents.setFrameRate(240);
    this.window.webContents.stopPainting();
  }

  private readonly onPaint = (event: Event<WebContentsPaintEventParams>) => {
    const texture = event.texture;
    if (!texture) return;
    if (!this.receive || texture.textureInfo.widgetType !== "frame") { texture.release(); return; }
    const receive = this.receive;
    receive(texture);
  };

  async frame(command: string, cancellation: AbortSignal, readResult?: (result: unknown) => boolean) {
    this.renderingStarted = true;
    const signal = AbortSignal.any([cancellation, this.renderer.signal]);
    signal.throwIfAborted();
    const contents = this.window.webContents;
    const commandStarted = performance.now();
    const rendered = await new Promise<unknown>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, {once: true});
      void contents.executeJavaScript(command).then(
        value => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        error => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
    signal.throwIfAborted();
    this.timings.rendererCommandMs += performance.now() - commandStarted;
    if (rendered === false || (readResult && !readResult(rendered))) {
      this.timings.skippedFrames++;
      return null;
    }
    if (rendered === "reuse") {
      this.timings.reusedFrames++;
      return rendered;
    }
    const paintStarted = performance.now();
    return new Promise<OffscreenSharedTexture>((resolve, reject) => {
      const finish = () => {
        this.receive = undefined;
        clearTimeout(timeout);
        clearTimeout(restart);
        signal.removeEventListener("abort", abort);
        if (!contents.isDestroyed()) contents.stopPainting();
      };
      const abort = () => { finish(); reject(signal.reason); };
      const timeout = setTimeout(() => {
        finish();
        reject(new Error("Electron 离屏渲染重试后仍未交出 D3D11 纹理"));
      }, 8000);
      const restart = setTimeout(() => {
        if (contents.isDestroyed()) return;
        this.timings.paintRestarts++;
        // Request another capture of the current canvas. The renderer's frame
        // index has already advanced, so do not run the drawing command again.
        contents.stopPainting();
        contents.startPainting();
      }, 750);
      this.receive = texture => {
        finish();
        const {codedSize, visibleRect, pixelFormat} = texture.textureInfo;
        const aspectError = Math.abs(codedSize.width * this.height - codedSize.height * this.width);
        if ((pixelFormat !== "rgba" && pixelFormat !== "bgra") || visibleRect.x !== 0 || visibleRect.y !== 0 ||
            visibleRect.width !== codedSize.width || visibleRect.height !== codedSize.height ||
            codedSize.width <= 0 || codedSize.height <= 0 || aspectError > this.width + this.height) {
          texture.release();
          reject(new Error(`共享叠层纹理尺寸或格式不匹配。画布 ${this.width}×${this.height}，纹理 ${codedSize.width}×${codedSize.height}，可见区 ${visibleRect.width}×${visibleRect.height}（${visibleRect.x}, ${visibleRect.y}），格式 ${pixelFormat}。`));
          return;
        }
        this.timings.paintWaitMs += performance.now() - paintStarted;
        this.timings.capturedFrames++;
        resolve(texture);
      };
      signal.addEventListener("abort", abort, {once: true});
      // Start the shared-texture capturer after the canvas draw. invalidate()
      // only invokes Electron's bitmap composition path for this window.
      contents.startPainting();
    });
  }

  async readStats() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.window.webContents.executeJavaScript("window.replayGpuOverlay.stats()"),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 500); }),
      ]);
    } catch (error) {
      console.warn("[export-gpu] renderer stats unavailable", error);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  close() {
    if (!this.window.isDestroyed()) this.window.destroy();
  }
}

export function createGpuOverlaySurface(width: number, rowHeight: number, requested: 1 | 2 | 4, allowFallback: boolean) {
  let textureRows = requested;
  for (;;) {
    const surface = new GpuOverlayWindow(width, rowHeight * textureRows);
    if (textureRows === 1 || !allowFallback) return {surface, textureRows};
    const [actualWidth, actualHeight] = surface.window.getContentSize();
    if (actualWidth === width && actualHeight === rowHeight * textureRows) return {surface, textureRows};
    surface.close();
    textureRows = textureRows === 4 ? 2 : 1;
    console.info(`[export-gpu] Offscreen canvas constrained to ${actualWidth}×${actualHeight}; using ${textureRows} frame(s) per texture.`);
  }
}

export function windowsTextureHandle(texture: OffscreenSharedTexture) {
  const handle = texture.textureInfo.handle.ntHandle;
  if (!handle || (handle.length !== 8 && handle.length !== 4)) throw new Error("共享纹理缺少有效的 Windows 句柄");
  return handle.length === 8 ? handle.readBigUInt64LE() : BigInt(handle.readUInt32LE());
}
