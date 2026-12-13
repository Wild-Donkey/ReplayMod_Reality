import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import type { ForgeConfig } from "@electron-forge/shared-types";
import { MakerZIP } from "@electron-forge/maker-zip";
import { VitePlugin } from "@electron-forge/plugin-vite";

const requireFromSource = createRequire(path.resolve("package.json"));
const { buildCore, resource: coreResource } = requireFromSource("./scripts/native/build-core.cjs") as {
  buildCore(force?: boolean): string;
  resource: string;
};
const windowsExifToolResources = ["../.tools/exiftool/exiftool.exe", "../.tools/exiftool/exiftool_files"];
const buildExportTexture = requireFromSource("./scripts/native/build-export-texture.cjs") as
  { (amf?: boolean, nativeMap?: boolean): string; configureMapSdk(): string | undefined };

function buildWindowsExporters() {
  const sdk = buildExportTexture.configureMapSdk();
  const amf = Boolean(process.env.REPLAYMOD_AMF_SDK_INCLUDE);
  const resources = [buildExportTexture()];
  if (amf) resources.push(buildExportTexture(true));
  if (sdk) {
    resources.push(buildExportTexture(false, true));
    if (amf) resources.push(buildExportTexture(true, true));
    resources.push(path.resolve(sdk, "bin/maplibre-native-c.dll"), path.resolve(sdk, "share/maplibre-native-c"));
    const runtime = path.resolve(sdk, "bin/vcruntime140.dll");
    if (existsSync(runtime)) resources.push(runtime);
  }
  return resources;
}

class PortableZipMaker extends MakerZIP {
  override async make(options: Parameters<MakerZIP["make"]>[0]): Promise<string[]> {
    if (options.targetPlatform !== "win32") return super.make(options);
    const { dir, makeDir, packageJSON, targetArch } = options;
    const output = path.join(makeDir, "zip", "win32", targetArch, `${path.basename(dir)}-${packageJSON.version}.zip`);
    const temporary = `${output}.${process.pid}.tmp`;
    await mkdir(path.dirname(output), { recursive: true });
    try {
      // Forge's Windows .NET ZIP writer fails on long PyTorch resource paths.
      await promisify(execFile)("tar.exe", ["--format=zip", "-cf", temporary, "-C", dir, "."], { windowsHide: true });
      await rename(temporary, output);
      return [output];
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

const config: ForgeConfig = {
  hooks: {
    preStart: async () => {
      const rebuild = process.env.REPLAYMOD_REBUILD_NATIVE === "1";
      if (process.platform === "win32") {
        try { buildWindowsExporters(); }
        catch (error) { console.warn("Windows GPU export helper could not be built", error); }
      }
      buildCore(rebuild);
      const helpers = process.platform === "win32"
        ? [["hdr-display.exe", "build-hdr.cjs"], ["scroll-input-win.node", "build-scroll-input.cjs"]]
        : process.platform === "darwin"
          ? [["hdr-display", "build-hdr.cjs"], ["scroll-input.node", "build-scroll-input.cjs"]]
          : [];
      for (const [output, script] of helpers) {
        if (!rebuild && existsSync(path.join("native/build", output))) continue;
        try {
          console.log(`Building ${output}...`);
          requireFromSource(`./scripts/native/${script}`)(rebuild);
          console.log(`${output} ready.`);
        } catch (error) {
          if (rebuild || process.platform !== "win32") throw error;
          console.warn(`Windows native helper ${output} could not be built`, error);
        }
      }
    },
    postStart: async (_config, child) => {
      if (process.platform !== "win32" || !process.env.REPLAYMOD_STOP_FILE) return;
      child.once("exit", code => {
        if (code === null) return;
        const status = code >>> 0;
        if (status < 0x80000000) return;
        // Forge's Windows CLI wrapper can report success for native exception codes.
        console.error(`Electron terminated with Windows status 0x${status.toString(16).toUpperCase()}.`);
        process.exit(1);
      });
    },
    prePackage: async (forge, platform, arch) => {
      if (platform !== process.platform || arch !== process.arch) {
        throw new Error(`Native resources must be packaged on the target platform and architecture (${platform}/${arch}).`);
      }
      buildCore();
      if (platform === "win32") {
        const resources = forge.packagerConfig.extraResource as string[];
        forge.packagerConfig.extraResource = [...new Set([...resources, ...buildWindowsExporters()])];
      }
      if (process.platform === "win32" && windowsExifToolResources.every(file => existsSync(file))) {
        const resources = forge.packagerConfig.extraResource as string[];
        forge.packagerConfig.extraResource = [...new Set([...resources, ...windowsExifToolResources])];
      }
      if (process.platform === "darwin" || process.platform === "win32") {
        execFileSync(process.execPath, [path.resolve("scripts/native/build-hdr.cjs")], { stdio: "inherit" });
      }
      try {
        execFileSync(process.execPath, [path.resolve("scripts/native/build-scroll-input.cjs")], { stdio: "inherit" });
        if (process.platform === "win32") {
          const resources = forge.packagerConfig.extraResource as string[];
          forge.packagerConfig.extraResource = [...new Set([...resources, "native/build/scroll-input-win.node"])];
        }
      } catch (error) {
        if (process.platform !== "win32") throw error;
        console.warn("Windows touchpad helper could not be built", error);
      }
      if ((platform === "darwin" && arch === "arm64") || (platform === "win32" && arch === "x64")) {
        execFileSync(process.execPath, [path.resolve("resources/speech/bundle-runtime.cjs")], { stdio: "inherit" });
      }
    },
  },
  packagerConfig: {
    download: {cacheRoot: process.env.electron_config_cache, checksums: requireFromSource("electron/checksums.json")},
    extendInfo: {NSMicrophoneUsageDescription: "按住空格录制声音，并插入你的音频剪辑。"},
    name: "ReplayMod Reality",
    appBundleId: "com.replaymod.reality",
    asar: true,
    extraResource: process.platform === "darwin"
      ? [coreResource, "native/build/hdr-display", "native/build/scroll-input.node", "resources/speech", ...(process.arch === "arm64" ? ["../.tools/speech-runtime"] : [])]
      : process.platform === "win32" ? [coreResource, "native/build/hdr-display.exe", "resources/speech", ...(process.arch === "x64" ? ["../.tools/speech-runtime"] : [])] : [coreResource],
    executableName: process.platform === "win32" ? "ReplayModReality" : "ReplayMod Reality",
  },
  makers: [
    new PortableZipMaker({}, ["darwin", "linux", "win32"]),
  ],
  plugins: [
    new VitePlugin({
      build: [
        {
          entry: "apps/desktop/src/main/main.ts",
          config: "config/vite/main.config.ts",
          target: "main",
        },
        {
          entry: "apps/desktop/src/main/trajectoryWorker.ts",
          config: "config/vite/main.config.ts",
          target: "main",
        },
        {
          entry: "apps/desktop/src/preload/preload.ts",
          config: "config/vite/preload.config.ts",
          target: "preload",
        },
      ],
      renderer: [
        {
          name: "main_window",
          config: "config/vite/renderer.config.ts",
        },
      ],
    }),
  ],
};

export default config;
