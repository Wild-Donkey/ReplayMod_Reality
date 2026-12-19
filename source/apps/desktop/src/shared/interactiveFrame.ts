export type InteractiveMapCamera = readonly [longitude: number, latitude: number, zoom: number, bearing: number, pitch: number];

/** A rendered frame remains leased until the display has finished reading it. */
export interface InteractiveFrame {
  frame: number;
  width: number;
  height: number;
  pixelFormat: "bgra" | "rgba" | "rgbaf16";
  left?: number;
  top?: number;
}

export interface WindowsSharedFrame extends InteractiveFrame {
  handle: string;
}
