# 安装、开发与排错

## 源码启动

在项目根目录运行，依赖通过锁文件安装：

```bash
npm --prefix source ci
npm --prefix source start
```

需要 Node.js 20.19+ 或 22.12+ 与 npm。Windows PowerShell 执行策略阻止 npm 时使用 `npm.cmd`。根目录的 `Start-*` 入口共用 `source/scripts/start/launch.cjs`，自动切换目录、安装缺少的启动依赖，并验证 Electron 的实际运行文件；若 npm 安装了 Electron 包但跳过了其安装脚本，启动器会下载 Electron 压缩包并用系统解压工具展开运行时。macOS/Linux 需要 `unzip`，Windows 使用系统自带的 `tar.exe`。Linux 文件管理器的双击行为取决于本机设置。

源码启动需要 CMake 3.20+。Windows 和 Linux 还需要 Ninja。C++ 核心和 Windows 地图及导出程序由 CMake 配置，构建工具按源文件和头文件依赖增量编译，并显示已完成的任务数。中间文件保存在系统临时目录的 `replaymod-native-build` 下，启动和打包继续从 `source/native/build/` 读取最终程序。可使用对应的 `Start-*-Rebuild` 入口强制重编原生组件。

macOS 编译需要 Xcode Command Line Tools。缺少 Ninja 时自动使用系统 Make。双击启动和安装脚本会查找 Homebrew 默认路径、`/Applications/CMake.app` 和项目下的 `.tools/cmake-*-macos-*/CMake.app`。触控板模块还需要 Node.js C headers。可用 `REPLAYMOD_NODE_HEADERS` 指定包含 `node_api.h` 的目录。Linux 编译 C++ 核心需要 C++17 编译器。

已有项目本地工具链时，可在 macOS / Linux 使用：

```bash
bash source/scripts/tools/with-local-tools.sh npm --prefix source ci
bash source/scripts/tools/with-local-tools.sh npm --prefix source start
```

`.tools` 不随仓库分发，包装脚本不会自动下载其中的工具。切换电脑或系统后重新安装依赖，不复制其他平台的 node_modules。

关闭最后一个窗口会退出应用并结束开发启动命令。也可在启动终端按 Ctrl+C。退出时会取消进行中的导出和语音任务，并等待缓存写入。开发启动日志保存在应用数据目录的 `desktop-start.log`。

### macOS 原生主地图

主地图和视频预览的小地图底图在 macOS 14.3 或更新版本上使用 MapLibre Native C++ 和 Metal。开发启动及打包需要 [MapLibre Native FFI v0.202612.2](https://github.com/maplibre/maplibre-native-ffi/releases/tag/v0.202612.2) 的 `MaplibreNativeC.xcframework.zip`。解压到 `.tools/maplibre-native-ffi/v0.202612.2/`，或设置 `REPLAYMOD_MAPLIBRE_NATIVE_SDK` 指向解压后的 `MaplibreNativeC.xcframework`。启动器自动编译渲染程序，打包时将程序和框架一起放入应用资源目录。

C++ 将地图绘制到 Metal 的 IOSurface。应用当前读取 SDR 像素并在 Electron 画布上显示。预览仪表、视频小地图上的轨迹合成和成片导出继续使用 macOS 原有路径。

## Windows

在项目根目录双击 `Start-Windows.cmd`。

Windows 启动终端会实时显示构建阶段、stdout 和 stderr，并把 Forge 与 Electron 的输出保存在 `desktop-start.log`。需要强制重编译原生组件时运行 `Start-Windows-Rebuild.cmd`。

运行 `Start-Windows-Debug.cmd` 可用现有配置启动性能调试。终端和日志每两秒记录 Electron 各进程的 CPU 和工作集内存。通过「视图 → 开发者工具」打开 Performance 面板，可以录制拖图、缩放和回放的帧时序。

调试模式的「视图 → 检查导出 GPU 共享纹理」会生成离屏测试图。如果已有视频，测试以 60 fps 在共享纹理中绘制两帧，再由原生进程逐帧合成并编码为 H.264。最后按同一时间区间封装原片音频。控制台的 `[export-gpu]` 日志会记录结果。测试视频在检查后清除。

Windows 可在 H.264 导出设置的「编码器」里选择「D3D11 · Media Foundation」或「D3D11 · AMD AMF」。两者都使用共享纹理，要求按原片分辨率和目标码率导出，且原片可由 Windows 的 D3D11 视频解码器解码。导出使用拟合轨迹和标注，日志会记录帧数、总耗时及渲染与编码耗时。

构建 AMD AMF 编码器时，将 `REPLAYMOD_AMF_SDK_INCLUDE` 指向 AMD SDK 的 `amf/public/include`，在仓库根目录运行 `node source/scripts/native/build-export-texture.cjs --amf`。从 `source` 运行 `npm run package` 时，同一个环境变量会让 Windows 包包含 AMF 编码器。应用检测到编码器和 AMD 运行库后，可在导出设置中直接选用 AMD AMF。

使用已保存的轨迹、视频和导出区间复测时，设置 `REPLAYMOD_GPU_EXPORT_PROBE=sequence-auto` 后运行 `Start-Windows-Debug.cmd`。可用 `REPLAYMOD_GPU_ENCODER=amf` 选择 AMF，用 `REPLAYMOD_GPU_PROBE_SECONDS` 指定诊断片段长度，用 `REPLAYMOD_GPU_PROBE_OUTPUT` 保留成片。日志分别记录共享纹理交付次数、等待时间、专用内存峰值和实际码率。

Windows 开发环境配置 `REPLAYMOD_MAPLIBRE_NATIVE_SDK` 并构建对应编码器的 `--map` 版本后，GPU 导出和 `sequence-auto` 会在已配置地图且有运动轨迹时选用 C++ 地图。启用该路径时，地图在编码进程内绘制，叠层捕获耗时 `render_ms` 为 0。`sequence-native-map` 可强制检查原生地图环境，缺少组件时直接报错。

桌面原生地图导出使用 `--stream-map-file`。桌面端一次提交地图样式、轨迹、姿态样本和导出时间网格。C++ 按帧率推进时间，计算相机和仪表，并在视频编码期间并行编码音频，随后封装 MP4。桌面端接收帧进度，在原生进程成功退出后发布成片。取消导出会关闭原生编码器和其 FFmpeg 子进程。

带地形的桌面原生导出和独立导出共用主地图的陆地与海底测光。在小地图需要重绘时采样，两次采样至少相隔 200 毫秒视频时间。色阶未变时直接使用该次原生底图。

天文图层的 C++ 输入包括视口采样网格、太阳方向、分类瓦片、掩膜和方位线。输出是带透明度的 RGBA 像素及曝光读数。`npm --prefix source run check:astronomy` 会对提交的 WebAssembly 检查海陆昼夜、光污染、曝光和方位像素。修改栅格器后，使用设置了 `WASI_SDK_PATH` 的环境运行 `node source/scripts/native/build-terrain-wasm.cjs` 重建模块。Windows 桌面诊断 `interactive-astronomy` 用固定海岸视口切换正午和午夜，再选择观测点并检查缩放。

地图相机、图层状态和帧尺寸及像素格式属于共用输入。Windows 的纹理句柄和释放确认由 DXGI 适配代码处理。macOS 与 Linux 可以复用相机和场景输入及天文栅格器，并各自实现纹理传输、呈现与编码。

视频预览的原生小地图也复用 C++ 测光。在相机变化时最多每 200 毫秒采样一次。纯相机更新低于重绘阈值时，C++ 确认已处理并复用上一张纹理。道路、建筑和地形开关更新当前预览地图会话。原生底图和仪表就绪后，预览窗口直接呈现两张纹理，C++ 为小地图纹理绘制圆形羽化。小地图随显示器 HDR 余量切换 FP16 或 SDR，即使视频暂停也会更新。

Windows 启动和打包入口会使用 `REPLAYMOD_MAPLIBRE_NATIVE_SDK` 指定的 SDK，或在 `.tools/maplibre-native-ffi/v*/maplibre-native-c-windows-x64` 下查找最新的完整 SDK，再构建带原生地图的编码器。便携包将运行库和许可证放进 `resources`，运行便携版时可直接使用包内组件。

Windows 的主地图、视频小地图、仪表预览和带叠层的成片导出使用 C++ 渲染。组件缺失或当前导出参数不受原生管线支持时，界面会报告对应功能不可用。主地图的足迹、照片点、标注几何、同步位置点、航线和机场均由原生地图绘制。天文视图由 C++ WebAssembly 栅格化光污染、昼夜、海陆遮罩和方位，桌面窗口显示像素结果。光污染图块共用磁盘缓存，缺失的光污染瓦片使用图集的黑瓦片。主地图与视频小地图通过 DXGI 句柄直接在沙盒显示进程导入 C++ 纹理。显示进程在 GPU 释放纹理后确认，C++ 才复用对应槽位。设置 `REPLAYMOD_GPU_EXPORT_PROBE=interactive-main-map` 可用已保存配置检查主地图首帧和缩放后的画面。原生主地图、视频小地图和 GPU 导出共用陆地高程和海底深度图层。海拔开关控制是否加载陆地 DEM 和海洋深度矢量瓦片。原生主地图会在视口停止移动 200 毫秒后，从已加载的陆地 DEM 和海底深度瓦片估算色阶。陆地采样使用 9×9 视口网格。原生主地图把 Windows 当前显示器的 HDR 余量交给 C++。C++ 执行色调转换并共享线性 FP16 纹理，窗口将纹理复制到扩展动态范围画布。HDR 开关在同一个地图会话内切换 SDR 和 FP16 输出。

独立原生导出入口为 `export-texture-map-win.exe --export-map <原片> <新成片.mp4> <ffmpeg.exe> <帧率> <帧数> <原片起点，单位 100 ns> <视频码率> [场景文件]`。地图样式和场景帧可从 UTF-8 场景文件读取，省略文件时从标准输入读取。两种方式均沿用 `--stream-map` 的协议。原生进程负责绘制、编码、封装音频和发布成片。命令退出码为 0 才表示成片已写入。

从源码目录上一级运行 `node source/scripts/native/export-saved-project.cjs <成片.mp4> [秒数]` 可读取当前 Windows 用户的保存项目并执行原生带地图导出。需要预先构建 `replaymod-core.exe` 和 `export-texture-map-win.exe`。SDK 的查找规则与 Windows 启动一致。Node 读取已有存档、原片和轨迹 CSV。视频和轨迹时间重叠时，入口按导出帧率调用与桌面端相同的原生轨迹拟合，并优先复用已缓存的 DJI 姿态样本。C++ 负责拟合、渲染与编码。

运行 `sequence-native-map` 诊断时，可用 `REPLAYMOD_GPU_PROBE_JOB` 指定新建的任务文件。从命令行运行 `export-texture-map-win.exe --export-job <任务文件> <新成片.mp4> <ffmpeg.exe>` 即可独立重跑。将 MapLibre Native SDK 的 `bin` 放入 PATH，并可通过 `REPLAYMOD_NATIVE_MAP_CACHE` 复用保存的地图缓存。任务文件包含原片路径和地图样式，样式可能包含地图服务密钥。

桌面端的原生主地图、视频预览和 GPU 导出共用应用缓存目录中的 `native-map.sqlite3`，缓存底图与 DEM 等资源。缓存读取在原生渲染进程执行，显示端保留上一张已完成的纹理。独立命令可通过 `REPLAYMOD_NATIVE_MAP_CACHE` 指定同一个数据库。未指定路径或数据库无法打开时，MapLibre 使用内存缓存。

原生主地图在同一个 C++ 地图会话内查询 MapTiler 和 LOOM 矢量瓦片、筛选线路、合并站点并绘制。浏览器在视口停止移动后请求刷新。轨道交通开关在当前会话内切换线路、站点和出入口。MapTiler 地铁出入口在街道级缩放显示编号或箭头。

实验主地图在 C++ 地图中绘制照片点和已提交的路线。视频小地图也在同一原生 GeoJSON 数据源绘制标注点位。数据变化更新现有数据源，底图与 DEM 会话可以继续复用。主地图的名称、点位标签和编辑手柄仍由现有界面绘制。

Windows 视频预览和导出共用 C++ 仪表、罗盘、方向箭头和小地图轨迹。预览叠层通过透明共享纹理更新，独立于底图。预览启动时按区间上传一次轨迹，播放时只提交时间和相机参数。只显示仪表或小地图前景时，C++ 会按实际绘制区域裁剪纹理。`REPLAYMOD_GPU_EXPORT_PROBE=interactive-video` 可检查已保存视频项目的原生叠层。

### Windows 导出优化记录

- Electron 只绘制裁剪后的叠层。视频帧和叠层像素留在 GPU 上，跨进程交付 D3D11 共享纹理句柄。C++ 负责原片解码、叠层合成、NV12 转换和 H.264 编码。1080p AMF 路径通常每张纹理打包四帧，原生编码器读完最后一帧就归还纹理。
- 小地图只在相机变化达到重绘阈值时更新底图和标注。轨迹和姿态箭头随帧更新，文字显示值相同时复用仪表绘制结果。过期图块在后台刷新，已落盘的图块可直接读取。
- AAC 音频与视频并行编码，最后由 FFmpeg 封装为 MP4。自动模式在检测到 AMF、输入为 H.264 或 HEVC、输出为原分辨率 H.264 且使用目标码率时，可走共享纹理导出。

以下为同一台 Windows 机器、使用现有项目配置的便携包实测，输出均为 1080p60。时间包含底图准备和 MP4 封装，不含应用启动与选文件。

| 编码器 | 片段 | 导出耗时 | 结果 |
| --- | --- | ---: | --- |
| AMD AMF | 15.65 秒，939 帧 | 7.61 秒 | 235 次纹理交付，931 帧复用底图 |
| AMD AMF | 267.1 秒，16,026 帧，带标注 | 74.89 秒 | 底图重绘 14 次，前 8 帧均检出测试标注和指南针 |
| Media Foundation | 60 秒，3,600 帧 | 23.78 秒 | 目标 24 Mbps，实测视频约 26.35 Mbps |

这些成片的音视频时长一致。地图资源就绪、离屏纹理交付与 GPU 转换的耗时会随素材、缓存和机器负载变化。复测优先使用现有项目和保存区间。诊断默认清理测试成片，仅在需要检查输出时使用 `REPLAYMOD_GPU_PROBE_OUTPUT`。

Windows 便携包也携带原生 GPU 导出器。要在便携版显示 GPU 检查菜单，在 PowerShell 中设置 `$env:REPLAYMOD_PERFORMANCE_DEBUG = "1"` 后，从同一个窗口启动 `ReplayModReality.exe`。

导出结束后的 `[export-gpu] memory` 日志同时记录地图重绘数 `mapFrames`、底图复用数 `reusedMapFrames` 和地图就绪累计耗时 `mapReadyMs`。该耗时包含地图初始化和标注就绪等待，适合与同次导出的离屏捕获及原生编码耗时一起查看。

从 `source` 运行 `native/build/export-texture-win.exe --transcode-probe <源视频> <测试输出.mp4>` 可单独检查源视频链路。诊断会转码前 60 个 SDR 视频帧，要求解码器返回 D3D11 纹理，并在 GPU 上将 NV12 或 P010 转为 NV12 后编码为 H.264。

运行 `native/build/export-texture-win.exe --stream-self-test <1080p 源视频> <测试输出.mp4> 600` 可测量连续 600 帧的原生合成。测试从 0.4 秒起按 60 fps 交替提交两张共享纹理，结束时的 `sourceConversions` 记录实际转换过的源视频底帧数。

导出完成后的 `[export-gpu] memory` 记录 Electron 主进程、渲染进程及 GPU 进程的工作集总和，并单独记录原生编码进程的峰值工作集、峰值提交内存及 DXGI 采样到的 GPU 内存峰值。GPU 内存峰值来自采样，和 GPU 利用率是两个指标。

也可以在 PowerShell 安装依赖、从源码运行并生成便携包。

```powershell
npm.cmd --prefix source ci
npm.cmd --prefix source start
npm.cmd --prefix source run setup:speech
npm.cmd --prefix source run package
npm.cmd --prefix source run make
```

Windows 开启「使用 HDR」后，源码版会根据窗口所在屏幕的 DXGI 峰值亮度和系统 SDR 白亮度计算 HDR 余量。编译 HDR 和触控板组件需要 PATH 中的 MinGW-w64 `gcc.exe` 和 `g++.exe`。启动器会先检查 C++ 数据服务握手，并在启用 Windows 原生主地图时验证其能输出 DXGI 共享纹理。编译或后端检查失败时，启动器会报告错误并退出，界面不会启动。

Windows x64 已使用测试窗口的实际句柄运行打包的 DXGI 和触控板组件。DXGI 读到了当前显示器的 HDR 状态与亮度余量。触控板组件已验证挂接 Chromium 子窗口、轮询和释放。Windows 接受了双指模拟输入，但测试窗口没有收到对应的平移或缩放事件。物理手势仍需设备实测。

`source/native/build/export-texture-win.exe --map-hdr-self-test` 验证 C++ 的 D3D11 HDR 色调转换。测试通过 DXGI 在两个设备间共享 FP16 纹理，并检查高光超过 SDR 白电平、灰阶和透明度。设置 `REPLAYMOD_GPU_EXPORT_PROBE=interactive-map` 和 `REPLAYMOD_NATIVE_HDR_PROBE=1` 可额外验证沙盒窗口将原生 FP16 地图纹理复制到扩展动态范围画布，并检查画布保留超白像素。这个诊断使用固定的 3 倍余量，并验证原地图会话可以切回 SDR。

`source/native/build/export-texture-win.exe --hdr10-encoder-self-test <测试成片.mp4>` 验证 Media Foundation 能将 D3D11 P010 纹理编码为 HEVC Main 10，并写入 BT.2020 和 PQ 色彩标记。测试输入由探针在内存中生成。`--transcode-hdr10 <输入.mp4> <新输出.mp4>` 验证 PQ 原片经硬件解码后保持 P010，直接交给同一个编码器。该命令只处理视频轨道。

`--hdr10-overlay-probe <输入.mp4> <新输出.mp4>` 在 GPU 上把探针叠层以 203 尼特 SDR 白点合入 P010 原片。完全透明的 2×2 色度块保留原始 YUV 码值。探针仍只处理视频轨道。

`export-texture-map-win.exe --export-hdr10-job <任务文件> <新成片.mp4> <ffmpeg.exe>` 可将地图、轨迹、罗盘和仪表合成到 PQ / BT.2020 原片，并输出 HEVC Main 10 和 AAC。任务文件沿用 `--export-job` 的结构。独立命令也可直接从保存项目导出：`node source/scripts/native/export-saved-project.cjs --hdr10 <成片.mp4> [秒数]`。保存项目的原片必须是 PQ / BT.2020。桌面导出设置尚未提供 HDR10 选项。

`package` 生成可直接运行的应用目录。`make` 在 `source/out/make/zip/win32/x64/` 生成便携 ZIP，解压后运行 `ReplayModReality.exe`。Windows 构建需在 PATH 上提供 MinGW-w64 的 `gcc.exe`、`g++.exe` 和系统自带的 `tar.exe`。Windows x64 打包前使用 `uv.exe` 运行 `setup:speech`。开发启动日志位于 `%APPDATA%\ReplayMod Reality\desktop-start.log`。

在 `source` 目录运行 `npm run check:shutdown -- window` 可复验 Windows 开发启动。先正常关闭已有的开发窗口。检查使用 `REPLAYMOD_WINDOWS_TEST_PROFILE` 将 Electron 配置、会话、崩溃转储和磁盘缓存集中到仓库的 `.tools/windows-test/`，并将 `APPDATA`、`LOCALAPPDATA`、`TEMP` 和 `TMP` 指向其中的子目录。它验证 Vite 页面渲染和 C++ CSV 导入，再关窗并确认启动器及受跟踪的进程退出。Windows CI 也运行这项检查。

视频工具可以放进 PATH，也可放进项目根目录或应用 EXE 旁的 `.tools`。在 `.tools/ffmpeg/bin` 或 `.tools/ffmpeg` 中放置 `ffmpeg.exe` 和 `ffprobe.exe`。在 `.tools/exiftool` 中放置 `exiftool.exe` 和随包的 `exiftool_files`。在 `.tools/gpac` 中放置 GPAC 的 `MP4Box.exe` 及其依赖。透明 WebM 导出需要包含 `libvpx-vp9` 的 FFmpeg。Windows x64 的本地 Qwen 语音识别使用 PyTorch CPU 后端，模型安装方式见 [本地语音模型](local-speech-models.md)。

## 检查与打包

以下命令均从项目根目录执行：

```bash
npm --prefix source run check
npm --prefix source run check:shutdown
npm --prefix source run check:annotations
npm --prefix source run check:export:encoder
npm --prefix source run check:picking:gpu
npm --prefix source run package
npm --prefix source run make
```

- `check`：类型、存储、缓存、标注、时间轴、天文、渲染、地形和飞行检查。标注检查使用下述本地样本。
- `check:shutdown`：验证子进程退出。在 macOS 和 Linux 图形会话中，还会用临时配置启动真实应用，验证关窗、Ctrl+C、超时兜底及进程回收。运行前请退出已有的开发实例。
- `check:annotations`：JSON / KML 往返检查，需要本机 `RawData/annotations/annotations.json`。
- `check:media-alignment`：视频时间字段、时间码、备份与 GPS 运动处理检查。
- `check:audio-edit`：声音 token 编排、时间范围、PCM 拼接与字幕时间检查。
- `check:local-speech`：推理进程协议、模型发现、选择、断点下载和文件完整性检查。
- `check:export:layout`：独立 Electron 窗口检查生产 CSS 下 720p／1080p／4K 导出画布尺寸与清理，需要图形会话。
- `check:export:encoder`：实际编码并解码透明 VP9，检查帧数、帧率、Alpha、分段、取消与文件保护；需要支持 `libvpx-vp9` 的 FFmpeg 和 FFprobe，不启动 Electron。
- `check:picking:gpu`：独立 Electron 窗口验证 18 万点拾取、DPR 1/2/3、可见标注与曲线、背景交接、图层隐藏恢复和离屏尺寸；需要可正常启动 Electron 与 WebGL2 的图形会话，无法由普通类型检查代替。
- `package`：构建当前平台应用，产物位于根目录 `out/`。
- `make`：通过 Forge 生成当前平台配置的分发产物。打包不等于已经配置签名、公证或跨平台构建环境。

Windows x64 在 AMD Radeon 890M 上以默认 ANGLE D3D11 后端通过了 DPR 1、2、3 的完整拾取用例。修复前，Deck 在着色器辅助函数内读取 `gl_InstanceID` 时，拾取缓冲返回空结果。改为在调用处读取实例编号，继续使用 Deck 的颜色编码和排除规则。用例同时验证地图轨迹、标注、时间轴曲线以及 WebGL 上下文丢失后的回退和恢复。

同一台机器改用 Vulkan 后，应用仍能用模拟底图导出带小地图的 H.264 成片，但 `check:terrain:gpu` 和 `check:display:gpu` 均因 WebGPU 无可用适配器而失败。默认后端通过了这两个 WebGPU 用例。

设置 `REPLAY_PICK_VANILLA=1` 可单独运行 Deck 的地图单点测试，设为 `orthographic` 可测试正交视图。

地图交互的 CPU 拾取通过了命中半径、照片重合优先级、倾斜视角和日期变更线两侧的测试。

macOS 双击 `Install-MacOS.command` 会打包并安装至 `~/Applications/ReplayMod Reality.app`，更新前退出旧版。打包应用无需目标用户安装 Node.js；媒体工具和识别模型仍需按实际分发方案准备。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 启动脚本提示找不到 Node.js | 安装符合要求的 Node.js / npm，或准备本平台的 `.tools` 工具链 |
| 更新后依赖损坏或启动失败 | 重新运行根目录的 `Start-*` 入口；它会检查并补齐 Electron 运行时。若仍失败，再在根目录运行 `npm --prefix source ci` 并保留终端错误信息 |
| 地图未加载 | 在应用中输入或更新 MapTiler API Key，检查网络和服务访问情况 |
| 视频探测或字幕失败 | 检查 FFmpeg / FFprobe、本地语音环境及已选择的 ASR／对齐模型，见 [媒体处理](media.md) |
| 修改主进程或原生模块后效果未变 | 完全退出并重新启动应用，网页热更新不会替换原生对象 |
| 想清理缓存 | 从「设置」打开实际缓存目录，退出后删除；见 [存储说明](storage.md) |

仅检查启动环境而不打开应用：`node source/scripts/start/launch.cjs --check`。
Windows 软件编码支持 H.264 和 HEVC 原片的自定义输出尺寸。C++ 在 GPU 上保持原片宽高比并补黑边，再按输出尺寸绘制地图和仪表。FFmpeg 接收合成后的 NV12 帧并编码。使用已保存的项目运行 `REPLAYMOD_GPU_EXPORT_PROBE=sequence-software`，可检查 1024×768 的 HEVC 按画质导出。

命令行原生导出支持 `--h264` 和 `--hevc` 软件编码，输出为 MP4。使用 `--transparent` 可生成带 Alpha 通道的 VP9 WebM。三种模式从已保存项目读取导出区间、帧率、目标码率和输出尺寸。透明模式可读取已对齐视频的姿态，也支持仅有轨迹的项目。

Windows 自动编码在原生场景可用时也支持按画质和自定义尺寸导出。桌面端探测可用的 FFmpeg 硬件编码器，C++ 合成后将帧交给选中的编码器。没有可用的硬件编码器时，C++ 使用 FFmpeg 软件编码。可用 `REPLAYMOD_GPU_EXPORT_PROBE=sequence-ffmpeg-auto` 验证这条路径。

桌面导出格式「合成 MP4 · HDR10」使用 C++ 的 P010 合成及 Media Foundation HEVC Main 10 编码。需要使用带 PQ、BT.2020 和有限范围标记的十位原片，并按原片尺寸和目标码率输出。纯视频和仅仪表可直接导出，加入轨迹小地图时需要原生地图组件。

使用 C++ 场景的 MP4 导出由原生任务启动 FFmpeg 处理音频和封装。桌面端接收任务进度，完成后将成片发布到用户选择的位置。

自动编码选中 AMD AMF 且已构建相应的原生 AMF 组件时，D3D11 纹理直接进入 H.264 或 HEVC 编码器。日志中的 `directAmfFrames` 记录直接编码的帧数。命令行可用 `--amf-hevc` 从已保存项目验证带地图的原生 HEVC 编码。

原生透明 WebM 只绘制和传输覆盖仪表或小地图的底部画带。FFmpeg 补齐透明区域，成片保留所选分辨率。日志中的 `encoderPipeBytes` 记录传给 FFmpeg 编码器的原始帧字节数。

Windows 原生主地图可在未设置地图服务密钥时打开。此时绘制本地足迹、照片点和标注，可在设置中添加密钥来加载道路、地形和交通图层。
