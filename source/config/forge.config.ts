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
const {buildMacMap} = requireFromSource("./scripts/native/build-map-mac.cjs") as {
  buildMacMap(force?: boolean): string[];
};

const windowsExifToolResources = ["../.tools/exiftool/exiftool.exe", "../.tools/exiftool/exiftool_files"];
const buildExportTexture = requireFromSource("./scripts/native/build-export-texture.cjs") as
  { (amf?: boolean, nativeMap?: boolean): string; configureMapSdk(): string | undefined };

function buildWindowsExporters(sdk: string | undefined) {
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

const platform = process.platform;
const windows = platform === "win32";
const mac = platform === "darwin";
const desktopHelpers = windows || mac ? [
  {output: windows ? "hdr-display.exe" : "hdr-display", script: "build-hdr.cjs", optionalInPackage: false},
  {output: windows ? "scroll-input-win.node" : "scroll-input.node", script: "build-scroll-input.cjs", optionalInPackage: windows},
] : [];
const bundleSpeechRuntime = mac && process.arch === "arm64" || windows && process.arch === "x64";

function buildDesktopHelpers(rebuild: boolean, packaging: boolean) {
  const resources: string[] = [];
  for (const {output, script, optionalInPackage} of desktopHelpers) {
    const resource = path.join("native/build", output);
    if (packaging || rebuild || !existsSync(resource)) {
      console.log(`Building ${output}...`);
      try {
        requireFromSource(`./scripts/native/${script}`)(rebuild);
      } catch (error) {
        if (!packaging || !optionalInPackage) throw error;
        console.warn("Windows touchpad helper could not be built", error);
        continue;
      }
      console.log(`${output} ready.`);
    }
    resources.push(resource);
  }
  return resources;
}

function buildPlatformMaps(rebuild: boolean, requireMap: boolean) {
  if (mac) return {resources: buildMacMap(rebuild)};
  if (!windows) return {resources: []};
  const sdk = buildExportTexture.configureMapSdk();
  if (requireMap && !sdk) {
    throw new Error("The Windows C++ map backend requires MapLibre Native. Set REPLAYMOD_MAPLIBRE_NATIVE_SDK to the extracted SDK.");
  }
  return {sdk, resources: buildWindowsExporters(sdk)};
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
  outDir: "../output",
  hooks: {
    preStart: async () => {
      const rebuild = process.env.REPLAYMOD_REBUILD_NATIVE === "1";
      const core = buildCore(rebuild);
      const {sdk} = buildPlatformMaps(rebuild, true);
      buildDesktopHelpers(rebuild, false);
      console.log("Checking C++ dataset service...");
      const ping = Buffer.alloc(32);
      ping.writeDoubleLE(1, 0);  // Request ID
      ping.writeDoubleLE(10, 8); // Dataset service ping command
      ping.writeDoubleLE(1, 16); // Dataset ID required by the frame format
      const reply = execFileSync(core, ["--datasets"], { input: ping, windowsHide: true, timeout: 10_000 });
      if (reply.length !== 24 || reply.readDoubleLE(0) !== 1 || reply.readDoubleLE(8) !== 0 || reply.readDoubleLE(16) !== 0) {
        throw new Error("The C++ dataset service failed its startup handshake.");
      }
      if (sdk) {
        console.log("Checking C++ map renderer...");
        const report = execFileSync(path.resolve("native/build/export-texture-map-win.exe"), ["--check-interactive-map"], {
          stdio: ["ignore", "pipe", "inherit"], windowsHide: true, timeout: 15_000, encoding: "utf8",
          env: {...process.env, PATH: `${path.join(sdk, "bin")}${path.delimiter}${process.env.PATH ?? ""}`,
            REPLAYMOD_NATIVE_MAP_CACHE: ""},
        });
        if (report.trim() !== "C++ map renderer produced a shared texture.") {
          throw new Error("The C++ map renderer did not confirm that its shared texture was ready.");
        }
        console.log(report.trim());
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
      const {resources} = buildPlatformMaps(false, false);
      resources.push(...buildDesktopHelpers(false, true));
      if (windows && windowsExifToolResources.every(file => existsSync(file))) resources.push(...windowsExifToolResources);
      forge.packagerConfig.extraResource = [...new Set([...(forge.packagerConfig.extraResource as string[]), ...resources])];
      if (bundleSpeechRuntime) {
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
    extraResource: [coreResource, "native/vendor/libwebp/COPYING", "native/vendor/libwebp/PATENTS", ...(windows || mac ? ["resources/speech"] : []),
      ...(bundleSpeechRuntime ? ["../.tools/speech-runtime"] : [])],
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
