import decodeWebp, { init } from "@jsquash/webp/decode.js";
import decoderWasm from "@jsquash/webp/codec/dec/webp_dec.wasm?url&inline";
import { PNG } from "pngjs";

let decoder: Promise<void> | undefined;

function checkDimensions(width: number, height: number) {
  if (!width || !height || width > 1024 || height > 1024) throw new Error("地形瓦片尺寸无效");
}

async function decodeTile(bytes: Uint8Array) {
  if (bytes.length < 8 || bytes.length > 32 * 1024 * 1024) {
    throw new Error("地形瓦片图像大小无效");
  }
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (header.getUint32(0) === 0x89504e47 && header.getUint32(4) === 0x0d0a1a0a) {
    if (bytes.length < 33 || header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) {
      throw new Error("地形 PNG 瓦片标头无效");
    }
    checkDimensions(header.getUint32(16), header.getUint32(20));
    return PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }
  if (bytes.length < 16 || header.getUint32(0) !== 0x52494646 || header.getUint32(8) !== 0x57454250) {
    throw new Error("地形瓦片格式无效，预期 PNG 或 WebP");
  }

  // Elevation is encoded in the RGB bytes. Preserve them without color conversion or alpha blending.
  try {
    // Electron Forge emits CommonJS, where the decoder's default import.meta.url is unavailable.
    await (decoder ??= init({
      locateFile: () => decoderWasm,
      wasmBinary: Buffer.from(decoderWasm.slice(decoderWasm.indexOf(",") + 1), "base64"),
    }));
    const {buffer, byteOffset, byteLength} = bytes;
    const input = buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength
      ? buffer : Uint8Array.from(bytes).buffer;
    return await decodeWebp(input);
  } catch (cause) {
    throw new Error("无法解码 WebP 地形瓦片", {cause});
  }
}

export async function flightTerrainTile(bytes: Uint8Array): Promise<Uint8Array> {
  const {width, height, data} = await decodeTile(bytes);
  checkDimensions(width, height);
  // RMRRGBA1 + big-endian uint16 width and height + row-major RGBA8.
  const tile = Buffer.allocUnsafe(12 + data.length);
  tile.write("RMRRGBA1", 0, "ascii");
  tile.writeUInt16BE(width, 8);
  tile.writeUInt16BE(height, 10);
  tile.set(data, 12);
  return tile;
}
