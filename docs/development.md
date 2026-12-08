# 安装、开发与排错

## 源码启动

在项目根目录运行，依赖通过锁文件安装：

```bash
npm --prefix source ci
npm --prefix source start
```

需要 Node.js 20.19+ 或 22.12+ 与 npm。Windows PowerShell 执行策略阻止 npm 时使用 `npm.cmd`。根目录的 `Start-*` 入口共用 `source/scripts/start/launch.cjs`，自动切换目录、安装缺少的启动依赖，并验证 Electron 的实际运行文件；若 npm 安装了 Electron 包但跳过了其安装脚本，启动器会下载 Electron 压缩包并用系统解压工具展开运行时。macOS/Linux 需要 `unzip`，Windows 使用系统自带的 `tar.exe`。Linux 文件管理器的双击行为取决于本机设置。

三个平台的普通启动入口和 `npm --prefix source start` 都复用 `source/native/build/` 中已有的原生组件，只编译缺失的文件。修改原生源码或切换 CPU 架构后，用对应的 `Start-*-Rebuild` 入口强制重编再启动。

macOS 编译需要 Xcode Command Line Tools，触控板模块还需要 Node.js C headers。可用 `REPLAYMOD_NODE_HEADERS` 指定包含 `node_api.h` 的目录。Linux 编译 C++ 核心需要 C++17 编译器。

已有项目本地工具链时，可在 macOS / Linux 使用：

```bash
bash source/scripts/tools/with-local-tools.sh npm --prefix source ci
bash source/scripts/tools/with-local-tools.sh npm --prefix source start
```

`.tools` 不随仓库分发，包装脚本不会自动下载其中的工具。切换电脑或系统后重新安装依赖，不复制其他平台的 node_modules。

关闭最后一个窗口会退出应用并结束开发启动命令。也可在启动终端按 Ctrl+C。退出时会取消进行中的导出和语音任务，并等待缓存写入。开发启动日志保存在应用数据目录的 `desktop-start.log`。

## Windows

在项目根目录双击 `Start-Windows.cmd`。

Windows 启动终端会实时显示构建阶段、stdout 和 stderr，并把 Forge 与 Electron 的输出保存在 `desktop-start.log`。需要强制重编译原生组件时运行 `Start-Windows-Rebuild.cmd`。

运行 `Start-Windows-Debug.cmd` 可用现有配置启动性能调试。终端和日志每两秒记录 Electron 各进程的 CPU 和工作集内存。通过「视图 → 开发者工具」打开 Performance 面板，可以录制拖图、缩放和回放的帧时序。

调试模式的「视图 → 检查导出 GPU 共享纹理」会生成离屏测试图。如果已有视频，测试以 60 fps 在共享纹理中绘制两帧，再由原生进程逐帧合成并编码为 H.264。最后按同一时间区间封装原片音频。控制台的 `[export-gpu]` 日志会记录结果。测试视频在检查后清除。

Windows 可在 H.264 导出设置的「编码器」里选择「D3D11 共享纹理（实验）」。目前使用与原片一致的分辨率及目标码率，原片需支持 Windows 的 D3D11 视频解码。导出使用真实拟合轨迹和标注，日志会记录帧数、总耗时及渲染与编码耗时。

构建 AMD AMF 编码器时，将 `REPLAYMOD_AMF_SDK_INCLUDE` 指向 AMD SDK 的 `amf/public/include`，在仓库根目录运行 `node source/scripts/native/build-export-texture.cjs --amf`。从 `source` 运行 `npm run package` 时，同一个环境变量会让 Windows 包包含 AMF 编码器。应用检测到编码器和 AMD 运行库后，可在导出设置中直接选用 AMD AMF。

使用已保存的轨迹、视频和导出区间复测时，设置 `REPLAYMOD_GPU_EXPORT_PROBE=sequence-auto` 后运行 `Start-Windows-Debug.cmd`。可用 `REPLAYMOD_GPU_ENCODER=amf` 选择 AMF，用 `REPLAYMOD_GPU_PROBE_SECONDS` 指定诊断片段长度，用 `REPLAYMOD_GPU_PROBE_OUTPUT` 保留成片。日志分别记录共享纹理交付次数、等待时间、专用内存峰值和实际码率。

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

Windows 开启「使用 HDR」后，源码版会根据窗口所在屏幕的 DXGI 峰值亮度和系统 SDR 白亮度计算 HDR 余量。编译 HDR 和触控板组件需要 PATH 中的 MinGW-w64 `gcc.exe` 和 `g++.exe`。普通启动时，已有 C++ 核心即可继续运行，即使这两个可选组件编译失败。强制重编时，编译失败会结束启动并报告错误。

Windows x64 已使用测试窗口的实际句柄运行打包的 DXGI 和触控板组件。DXGI 读到了当前显示器的 HDR 状态与亮度余量。触控板组件已验证挂接 Chromium 子窗口、轮询和释放。Windows 接受了双指模拟输入，但测试窗口没有收到对应的平移或缩放事件。物理手势仍需设备实测。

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
