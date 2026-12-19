import { runChild } from "./childProcesses";
import path from "node:path";
import type {
  AccelerationBackend,
  EncoderCapability,
  MediaCapabilityReport,
  MediaSource,
  MediaTrack,
  MediaTrackKind,
} from "./types";


interface ProbeStream {
  readonly index?: number;
  readonly id?: string;
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly codec_tag_string?: string;
  readonly bit_rate?: string;
  readonly duration?: string;
  readonly nb_frames?: string;
  readonly width?: number;
  readonly height?: number;
  readonly avg_frame_rate?: string;
  readonly pix_fmt?: string;
  readonly color_transfer?: string;
  readonly color_primaries?: string;
  readonly color_space?: string;
  readonly color_range?: string;
  readonly tags?: Record<string, string>;
}

interface ProbeDocument {
  readonly format?: {
    readonly format_name?: string;
    readonly duration?: string;
    readonly tags?: Record<string, string>;
  };
  readonly streams?: readonly ProbeStream[];
}

const numericOrNull = (value: string | undefined): number | null => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

const frameRateOrNull = (value: string | undefined): number | null => {
  if (!value || !value.includes("/")) return numericOrNull(value);
  const [numerator, denominator] = value.split("/").map(Number);
  return Number.isFinite(numerator) && Number.isFinite(denominator) && denominator > 0 ? numerator / denominator : null;
};

const trackIdOrNull = (value: string | undefined): number | null => {
  if (!value) return null;
  const parsed = Number.parseInt(value, value.startsWith("0x") ? 16 : 10);
  return Number.isFinite(parsed) ? parsed : null;
};

const classifyTrack = (stream: ProbeStream): MediaTrackKind => {
  if (stream.codec_type === "video") return "video";
  if (stream.codec_type === "audio") return "audio";
  if (stream.codec_type === "subtitle") return "subtitle";
  return "telemetry";
};

const encoderCandidates: readonly [
  encoder: string,
  backend: AccelerationBackend,
  codec: "h264" | "hevc",
  hardwareAccelerated: boolean,
][] = [
  ["h264_videotoolbox", "videotoolbox", "h264", true],
  ["hevc_videotoolbox", "videotoolbox", "hevc", true],
  ["h264_nvenc", "nvenc", "h264", true],
  ["hevc_nvenc", "nvenc", "hevc", true],
  ["h264_qsv", "qsv", "h264", true],
  ["hevc_qsv", "qsv", "hevc", true],
  ["h264_amf", "amf", "h264", true],
  ["hevc_amf", "amf", "hevc", true],
  ["h264_vaapi", "vaapi", "h264", true],
  ["hevc_vaapi", "vaapi", "hevc", true],
  ["libx264", "cpu", "h264", false],
  ["libx265", "cpu", "hevc", false],
];

export const detectMediaCapabilities = async (): Promise<MediaCapabilityReport> => {
  const diagnostics: string[] = [];
  let ffmpegAvailable = false;
  let ffprobeAvailable = false;
  let encoderOutput = "";

  try {
    await runChild("ffprobe", ["-version"], {});
    ffprobeAvailable = true;
  } catch {
    diagnostics.push("未找到 ffprobe；无法读取媒体轨道。");
  }

  try {
    const result = await runChild("ffmpeg", ["-hide_banner", "-encoders"], {
      maxBuffer: 8 * 1024 * 1024,
    });
    ffmpegAvailable = true;
    encoderOutput = `${result.stdout}\n${result.stderr}`;
  } catch {
    diagnostics.push("未找到 ffmpeg；分析结果暂时无法渲染输出。");
  }

  const encoders: EncoderCapability[] = encoderCandidates
    .filter(([encoder]) => new RegExp(`\\b${encoder}\\b`).test(encoderOutput))
    .map(([encoder, backend, codec, hardwareAccelerated]) => ({
      encoder,
      backend,
      codec,
      hardwareAccelerated,
    }));

  if (ffmpegAvailable && encoders.length === 0) {
    diagnostics.push("FFmpeg 未报告受支持的 H.264/HEVC 编码器。");
  }

  return { ffmpegAvailable, ffprobeAvailable, encoders, diagnostics };
};

export const probeMediaFile = async (sourcePath: string): Promise<MediaSource> => {
  const capabilities = await detectMediaCapabilities();

  if (!capabilities.ffprobeAvailable) {
    throw new Error(capabilities.diagnostics.join(" "));
  }

  const { stdout } = await runChild("ffprobe", [
    "-v",
    "error",
    "-show_format",
    "-show_streams",
    "-of",
    "json",
    sourcePath,
  ], { maxBuffer: 32 * 1024 * 1024 });
  const document = JSON.parse(stdout) as ProbeDocument;
  const streams = document.streams ?? [];
  const tracks: MediaTrack[] = streams.map((stream, position) => ({
    index: stream.index ?? position,
    trackId: trackIdOrNull(stream.id),
    kind: classifyTrack(stream),
    codec: stream.codec_name ?? "unknown",
    codecTag: stream.codec_tag_string ?? null,
    bitrate: numericOrNull(stream.bit_rate),
    width: Number.isInteger(stream.width) ? stream.width : null,
    height: Number.isInteger(stream.height) ? stream.height : null,
    frameRate: frameRateOrNull(stream.avg_frame_rate),
    ...(stream.codec_type === "video" && (stream.pix_fmt === "yuv420p10le" || stream.pix_fmt === "p010le") &&
      stream.color_transfer === "smpte2084" && stream.color_primaries === "bt2020" &&
      stream.color_space === "bt2020nc" && stream.color_range === "tv" ? {hdr10: true as const} : {}),
    durationSeconds: numericOrNull(stream.duration),
    sampleCount: numericOrNull(stream.nb_frames),
    language: stream.tags?.language ?? null,
    title: stream.tags?.title ?? stream.tags?.handler_name ?? null,
  }));
  const djiMetadataTrackIndexes = tracks
    .filter((track) => {
      const signature = `${track.codec} ${track.codecTag ?? ""} ${track.title ?? ""}`;
      return /\b(djmd|dbgi|dvtm)\b|dji/i.test(signature);
    })
    .map((track) => track.index);
  const formatTags = document.format?.tags ?? {};
  const makeSignature = Object.values(formatTags).join(" ");

  return {
    ...(Number.isFinite(Date.parse(formatTags.creation_time ?? ""))
      ? { creationTimeSeconds: Date.parse(formatTags.creation_time) / 1000 } : {}),
    sourcePath,
    sourceName: path.basename(sourcePath),
    format: document.format?.format_name ?? "unknown",
    durationSeconds: numericOrNull(document.format?.duration),
    tracks,
    isLikelyDji: djiMetadataTrackIndexes.length > 0 || /dji/i.test(makeSignature),
    djiMetadataTrackIndexes,
    capabilities,
  };
};
