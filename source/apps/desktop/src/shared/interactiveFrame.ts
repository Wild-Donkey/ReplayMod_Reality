export type InteractiveMapTransport = "rgba-pipe" | "dxgi";

export type InteractiveMapCamera = readonly [longitude: number, latitude: number, zoom: number, bearing: number, pitch: number];
export type NativeTerrainRamp = readonly (readonly [height: number, color: string])[];
export interface NativeTerrainRamps {land: NativeTerrainRamp; ocean: NativeTerrainRamp}
interface NativeTerrainRanges {
  landRange: readonly [number, number] | null;
  depthRange: readonly [number, number] | null;
}
export interface NativeTerrainLegendData extends NativeTerrainRamps, NativeTerrainRanges {}

// Native MapLibre paint expressions carry the stops actually used for this frame.
export interface NativeTerrainPaint extends NativeTerrainRanges {
  land: readonly unknown[] | null;
  ocean: readonly unknown[] | null;
}

/** A rendered frame remains leased until the display has finished reading it. */
export interface InteractiveFrame {
  frame: number;
  width: number;
  height: number;
  pixelFormat: "bgra" | "rgba" | "rgbaf16";
  left?: number;
  top?: number;
  camera?: InteractiveMapCamera;
  inputCamera?: InteractiveMapCamera;
  terrain?: NativeTerrainPaint;
}

export interface WindowsSharedFrame extends InteractiveFrame {
  handle: string;
}

export interface MacPixelFrame extends InteractiveFrame {
  pixels: Uint8ClampedArray<ArrayBuffer>;
}
