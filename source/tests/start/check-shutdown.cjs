const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
const footprintCheck = `(async () => {
  const bridge = window.replaymod;
  const samples = {coordinates: new Float64Array([0, 0, .00001, 0]),
    timestamps: new Float64Array([0, 1000])};
  const view = {zoom: 2, latitude: 0, diameter: 4, west: -1, east: 1, south: -1, north: 1};
  const coarse = await bridge.evaluateFootprintLod(1, {...view, previous: 'coarse'}, samples);
  const detailed = await bridge.evaluateFootprintLod(1, {...view, previous: coarse.lod, zoom: 20});
  return {coarse: coarse.lod, typed: coarse.coordinates instanceof Float64Array,
    coordinates: Array.from(coarse.coordinates), detailed: detailed.lod};
})()`;

async function checkFootprintBridge(url, electron) {
  const result = await evaluate(url, `
    ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(footprintCheck)})
  `);
  assert.deepEqual(result, {coarse: 'coarse', typed: true, coordinates: [0, 0], detailed: 'line'});
}

function processes() {
  if (process.platform === 'win32') {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    return JSON.parse(output).map(row => ({
      pid: row.ProcessId, parent: row.ParentProcessId, name: row.Name, command: row.CommandLine ?? '',
    }));
  }
  const output = execFileSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,command='], { encoding: 'utf8' });
  return output.trim().split('\n').map(line => {
    const [, pid, parent, group, status, command] = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return { pid: Number(pid), parent: Number(parent), group: Number(group), status, command };
  }).filter(process => !process.status.startsWith('Z'));
}

function tree(rows, pid) {
  const pids = new Set([pid]);
  for (let previousSize = 0; previousSize !== pids.size;) {
    previousSize = pids.size;
    for (const process of rows) if (pids.has(process.parent)) pids.add(process.pid);
  }
  return rows.filter(process => pids.has(process.pid));
}

async function checkWindowsWindow() {
  const launcher = path.join(root, 'scripts', 'start', 'launch.cjs').toLowerCase();
  assert(!processes().some(row => row.command.toLowerCase().includes(launcher)),
    'Close the existing ReplayMod Reality development window before running this integration test.');
  const profile = path.resolve(root, '../.tools/windows-test');
  const tmp = path.join(profile, 'tmp');
  const logs = path.join(profile, 'logs');
  const appData = path.join(profile, 'appData');
  const data = path.join(appData, 'ReplayMod Reality');
  for (const directory of [tmp, logs, data]) fs.mkdirSync(directory, {recursive: true});
  const lock = path.join(profile, 'running.lock');
  const descriptor = fs.openSync(lock, 'wx');
  const fixture = path.join(tmp, `shutdown-${process.pid}.csv`);
  const archive = path.join(data, 'user-archive.json');
  const log = path.join(logs, 'desktop-start.log');
  let original, archiveChanged = false, writingFixture = false;
  let npm, exited, output = '';
  try {
    fs.writeFileSync(fixture, 'dataTime,longitude,latitude,stepType\n1577836801,120,30,0\n1577836802,121,31,0\n1577836803,122,32,0\n', {flag: 'wx'});
    writingFixture = true;
    original = fs.existsSync(archive) ? fs.readFileSync(archive) : undefined;
    const state = original ? JSON.parse(original) : {format: 'replaymod.user-archive', version: 1, settings: {maptilerApiKey: ''}, workspace: {}, services: {}};
    state.lastDatasetSource = {mainFilePath: fixture, photoFilePath: null};
    delete state.lastDatasetCacheKey;
    fs.writeFileSync(archive, JSON.stringify(state));
    archiveChanged = true;
    const previousLogSize = fs.existsSync(log) ? fs.statSync(log).size : 0;
    npm = spawn('cmd.exe', ['/d', '/c', 'npm.cmd', 'start', '--', '--', '--inspect=127.0.0.1:0'], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {...process.env, TEMP: tmp, TMP: tmp, APPDATA: appData,
        LOCALAPPDATA: path.join(profile, 'sessionData'), REPLAYMOD_WINDOWS_TEST_PROFILE: profile},
    });
    for (const stream of [npm.stdout, npm.stderr]) stream.on('data', chunk => { output += chunk; });
    npm.once('exit', (code, signal) => { exited = {code, signal}; });
    npm.once('error', error => { exited = {error}; });
    const readLog = () => fs.existsSync(log) ? fs.readFileSync(log).subarray(previousLogSize).toString() : '';
    const url = await until('the Windows Electron inspector', () => {
      if (exited) throw new Error(output + readLog());
      return readLog().match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
    });
    const electron = 'process.mainModule.require("electron")';
    const imported = await until('the Windows app renderer and CSV import', () => evaluate(url, `(async () => {
      if (!process.mainModule) return;
      const {app, BrowserWindow} = ${electron};
      const [window] = BrowserWindow.getAllWindows();
      if (!window || window.webContents.isLoading()) return;
      const result = await window.webContents.executeJavaScript(${JSON.stringify(`(async () => {
        if (!document.querySelector('#root')?.childElementCount) return;
        const result = await window.replaymod.loadDefaultLocationCsv();
        return {name: result.sourceName, coordinates: Array.from(result.timelineCoordinates),
          typed: result.timelineCoordinates instanceof Float64Array};
      })()`)});
      return result && {pid: process.pid, data: app.getPath('userData'), url: window.webContents.getURL(), ...result};
    })()`));
    assert.match(imported.url, /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):/);
    assert.equal(fs.realpathSync(imported.data), fs.realpathSync(data));
    assert.deepEqual([imported.name, imported.coordinates, imported.typed], [path.basename(fixture), [120, 30, 121, 31, 122, 32], true]);
    await checkFootprintBridge(url, electron);
    const owned = tree(processes(), npm.pid);
    assert(owned.some(row => row.pid === imported.pid), 'Electron must belong to this test launch');
    assert(owned.some(row => row.name === 'replaymod-core.exe'), 'Expected the C++ core in the process tree');
    assert(owned.some(row => row.command.endsWith(' --footprint-lod')), 'Expected the active footprint LOD session');
    await evaluate(url, `(async () => {
      const [window] = ${electron}.BrowserWindow.getAllWindows();
      await window.webContents.executeJavaScript(${JSON.stringify(`window.addEventListener("beforeunload", () => {
        void window.replaymod.saveWorkspaceState({...window.replaymod.workspaceState, shutdownCheck: true});
      });`)});
      setTimeout(() => window.close(), 50);
      return true;
    })()`);
    const pids = new Set(owned.map(row => row.pid));
    await until('the Windows launcher and helpers to exit', () => exited && !processes().some(row => pids.has(row.pid)), 15000);
    assert.ifError(exited.error);
    assert.equal(exited.code, 0, output + readLog());
    assert.equal(JSON.parse(fs.readFileSync(archive, 'utf8')).workspace.shutdownCheck, true,
      'The final asynchronous workspace save must survive closing the window');
    assert.doesNotMatch(readLog(), /Timed out waiting for the desktop app to shut down/);
    console.log('Windows: Vite rendered, the C++ core imported three CSV points, and the launcher and all tracked helpers exited.');
  } finally {
    if (npm?.pid && !exited) {
      try { execFileSync('taskkill.exe', ['/PID', String(npm.pid), '/T', '/F'], {windowsHide: true, stdio: 'ignore', timeout: 5000}); }
      catch { npm.kill(); }
    }
    if (archiveChanged && original) fs.writeFileSync(archive, original);
    else if (archiveChanged) fs.rmSync(archive, {force: true});
    if (writingFixture) fs.unlinkSync(fixture);
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

async function until(label, callback, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await callback();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function evaluate(url, expression, timeoutMs = 5000) {
  // Electron can collect an inspector-awaited promise while the page initializes.
  // Record completion in the main process and query it with synchronous evaluations.
  const initialize = `(() => {
    const result = globalThis.__replayInspectorResult = {done: false};
    Promise.resolve().then(() => eval(${JSON.stringify(expression)})).then(
      value => Object.assign(result, {done: true, value}),
      error => Object.assign(result, {done: true, error: String(error?.stack ?? error)}));
  })()`;
  const poll = `(() => {
    const result = globalThis.__replayInspectorResult;
    if (result?.done) delete globalThis.__replayInspectorResult;
    return result;
  })()`;
  const socket = new WebSocket(url);
  let timeout, retry;
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Electron inspector request timed out')), timeoutMs);
      socket.addEventListener('error', () => reject(new Error('Could not connect to Electron inspector')), {once: true});
      const send = (id, expression) => socket.send(JSON.stringify({
        id, method: 'Runtime.evaluate', params: {expression, returnByValue: true},
      }));
      socket.addEventListener('open', () => send(1, initialize), {once: true});
      socket.addEventListener('message', event => {
        const message = JSON.parse(event.data);
        if (message.id !== 1 && message.id !== 2) return;
        if (message.error || message.result.exceptionDetails) {
          reject(new Error(JSON.stringify(message.error ?? message.result.exceptionDetails)));
          return;
        }
        const result = message.result.result.value;
        if (result?.done) {
          if (result.error) reject(new Error(result.error));
          else resolve(result.value);
        } else retry = setTimeout(() => send(2, poll), 20);
      });
    });
  } finally {
    clearTimeout(timeout);
    clearTimeout(retry);
    socket.close();
  }
}

function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

async function checkTypedCsvExport(url, electron, profile, readLog, withTrajectory) {
  const destination = path.join(profile, 'fixture.webm');
  await evaluate(url, `{
    ${electron}.dialog.showSaveDialog = async () => ({ canceled: false, filePath: ${JSON.stringify(destination)} });
    globalThis.testExportRates = [];
    ${electron}.ipcMain.on('media:post-gps', (_event, _id, request) => {
      if (request?.precision === 'export') globalThis.testExportRates.push(request.sampleRateHz);
    });
    true;
  }`);
  const renderer = `(async () => {
    const button = (root, label) => [...root.querySelectorAll('button')].find(item => item.textContent.trim() === label);
    const deadline = performance.now() + 5000;
    const until = async (name, find) => {
      let value;
      while (!(value = find())) {
        if (performance.now() >= deadline) throw new Error('Missing export control: ' + name);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      return value;
    };
    const tab = [...document.querySelectorAll('button')].find(item =>
      item.getAttribute('aria-label') === '视频与导出' || item.textContent.trim() === '视频与导出');
    tab?.click();
    const opener = await until('export button', () => document.querySelector('.overlay-export button'));
    opener.click();
    const dialog = await until('settings dialog', () => document.querySelector('[aria-label="导出设置"]'));
    const select = (label, value) => {
      const control = [...dialog.querySelectorAll('label')].find(item => item.textContent.startsWith(label))?.querySelector('select');
      if (!control) throw new Error('Missing setting: ' + label);
      control.value = value;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const map = [...dialog.querySelectorAll('label')].find(item => item.textContent.includes('轨迹小地图'))?.querySelector('input');
    if (map?.checked) map.click();
    select('导出格式', 'transparent');
    select('分辨率', '1280x720');
    select('帧率', '24');
    const start = await until('start export', () => {
      const control = button(dialog, '导出');
      return control && !control.disabled ? control : null;
    });
    start.click();
    return true;
  })()`;
  await evaluate(url, `${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(renderer)})`);
  const timing = await until('finished transparent export', () =>
    readLog().match(/\[offline-export\] complete frames=(\d+) elapsed_ms=(\d+) render_ms=(\d+) readback_ms=(\d+) write_ms=(\d+) finalize_ms=(\d+)/),
  60_000);
  if (withTrajectory) assert.deepEqual(await evaluate(url, 'globalThis.testExportRates'), [24]);
  const { streams: [stream] } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames',
    '-show_entries', 'stream=width,height,avg_frame_rate,nb_read_frames:stream_tags=alpha_mode', '-of', 'json', destination],
  { encoding: 'utf8', timeout: 15_000 }));
  assert.equal(stream.width, 1280);
  assert.equal(stream.height, 720);
  assert.equal(stream.nb_read_frames, '24');
  assert.equal(stream.avg_frame_rate, '24/1');
  assert.equal(stream.tags.alpha_mode, '1');
  const decoder = [...new Set((process.env.PATH ?? '').split(path.delimiter))]
    .filter(Boolean).map(directory => path.join(directory, 'ffmpeg'))
    .find(file => fs.existsSync(file) &&
      /\blibvpx-vp9\b/.test(execFileSync(file, ['-hide_banner', '-decoders'], { encoding: 'utf8', timeout: 5000 })));
  assert(decoder, 'Select an FFmpeg with a libvpx-vp9 decoder to check encoded alpha');
  const pixels = execFileSync(decoder, ['-v', 'error', '-c:v', 'libvpx-vp9', '-i', destination,
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
  { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
  assert.equal(pixels.length, 1280 * 720 * 4);
  let visible = 0;
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] > 16) visible++;
  assert(visible > 100 && visible < 1280 * 720, 'First encoded frame should contain the visible stats and transparent background');
  console.log(timing[0] + ` first_frame_visible_pixels=${visible}`);
}

async function check(mode) {
  const djiVideo = mode === 'window' && process.env.REPLAYMOD_CHECK_DJI_VIDEO;
  const djiFootprint = mode === 'window' && process.env.REPLAYMOD_CHECK_DJI_FOOTPRINT;
  assert.equal(Boolean(djiVideo), Boolean(djiFootprint), 'Provide both DJI video and footprint paths');
  const checkExport = mode === 'window' && process.env.REPLAYMOD_CHECK_TYPED_EXPORT === '1';
  assert(!checkExport || !djiVideo, 'The export test uses the bundled synthetic CSV fixture');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-shutdown-test-'));
  const config = path.join(profile, '.config');
  const logRoot = process.platform === 'darwin' ? path.join(profile, 'Library', 'Application Support') : config;
  const log = path.join(logRoot, 'ReplayMod Reality', 'desktop-start.log');
  const checkNativeTrajectory = mode === 'window' && (Boolean(djiVideo) || process.env.REPLAYMOD_CHECK_NATIVE_TRAJECTORY === '1');
  const csvStart = checkNativeTrajectory ? 1577836800 : 0;
  const video = djiVideo ? path.resolve(root, djiVideo) : path.join(profile, 'fixture.mp4');
  if (checkNativeTrajectory && !djiVideo) {
    try {
      execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-f', 'lavfi', '-i', 'color=size=32x32:rate=10',
        '-t', '2', '-c:v', 'mpeg4', '-metadata', 'creation_time=2020-01-01T00:00:00Z', video], { stdio: 'inherit' });
    } catch (error) {
      fs.rmSync(profile, { recursive: true, force: true });
      throw error;
    }
  }
  if (mode === 'window') {
    const footprint = path.join(profile, 'fixture.csv');
    const photo = path.join(profile, 'photo.csv');
    fs.writeFileSync(footprint, `dataTime,longitude,latitude,stepType\n${csvStart + 2},120,30,0\n${csvStart + 1},121,31,0\n`);
    fs.writeFileSync(photo, `dataTime,longitude,latitude\n${csvStart + 1},122,32\n`);
    const appData = path.dirname(log);
    fs.mkdirSync(appData, { recursive: true });
    fs.writeFileSync(path.join(appData, 'user-archive.json'), JSON.stringify({
      format: 'replaymod.user-archive',
      version: 1,
      settings: { maptilerApiKey: '' },
      workspace: {},
      services: {},
      lastDatasetSource: djiFootprint ? { mainFilePath: path.resolve(root, djiFootprint), photoFilePath: null }
        : { mainFilePath: footprint, photoFilePath: photo },
      ...(checkNativeTrajectory ? { lastMedia: { sourcePath: video } } : {}),
    }));
  }
  const readLog = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  const npm = spawn('npm', ['start', '--', '--', '--inspect=127.0.0.1:0', '--use-mock-keychain'], {
    cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, HOME: profile, CFFIXED_USER_HOME: profile, XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: path.join(profile, 'cache')},
  });
  let output = '';
  npm.stdout.on('data', chunk => { output += chunk; });
  npm.stderr.on('data', chunk => { output += chunk; });
  let exited;
  npm.once('exit', (code, signal) => { exited = {code, signal}; });
  npm.once('error', error => { exited = {error}; });
  let forge;
  let owned = [];
  let finished = false;
  try {
    forge = await until('the Forge process', () => {
      if (exited) throw new Error('npm exited before Forge started');
      return tree(processes(), npm.pid).find(row => row.command.includes('electron-forge.js start'));
    });
    const url = await until('the Electron inspector', () => {
      if (exited) throw new Error('npm exited before Electron started');
      return readLog().match(/Debugger listening on (ws:\/\/127\.0\.0\.1:\d+\/\S+)/)?.[1];
    });
    const electron = 'process.mainModule.require("electron")';
    const app = await until('the app window', () => evaluate(url, `(() => {
      const { app, BrowserWindow } = ${electron};
      const [window] = BrowserWindow.getAllWindows();
      return window && !window.webContents.isLoading() && window.webContents.getURL().startsWith('http://')
        && {pid: process.pid, data: app.getPath("userData")};
    })()`));
    assert.equal(fs.realpathSync(app.data), fs.realpathSync(path.join(logRoot, 'ReplayMod Reality')));
    await until('the C++ core process', () => processes().some(row =>
      row.parent === app.pid && row.command.includes('replaymod-core') && row.command.endsWith(' --datasets')
    ));
    owned = tree(processes(), npm.pid);
    assert(owned.some(process => process.pid === app.pid), 'Electron must belong to this test launch');

    const started = Date.now();
    if (mode === 'window') {
      if (process.platform === 'darwin') {
        await until('a displayed C++ Metal map frame', () => evaluate(url, `
          ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
            '(() => { const canvas = document.querySelector("canvas[data-frame-camera]"); ' +
            'return Boolean(window.replaymod.nativeMainMap && canvas?.getContext("2d")?.getImageData(0, 0, 1, 1).data[3]); })()')
        `), 20000);
        assert(tree(processes(), npm.pid).some(row => row.command.includes('interactive-map-mac --interactive-map')),
          'Expected the C++ map subprocess');
        const preview = `(async () => {
          const bridge = window.replaymod;
          const canvas = document.createElement('canvas');
          canvas.id = 'replay-map-preview-fixture';
          document.body.append(canvas);
          try {
            if (!bridge.nativePreviewMap || !await bridge.openNativeMap(canvas.id, 64, 64,
              {roads: false, buildings: false, elevation: false}, {type: 'FeatureCollection', features: []}, true)) return false;
            const frame = new Promise((resolve, reject) => {
              canvas.addEventListener('native-map-frame', resolve, {once: true});
              canvas.addEventListener('native-map-failed', () => reject(new Error('Native preview map failed')), {once: true});
            });
            bridge.moveNativeMap(canvas.id, [121, 31, 14, 0, 0]);
            await frame;
            return canvas.width === 64 && canvas.height === 64 && canvas.dataset.frameCamera?.startsWith('121 31 ');
          } finally {
            bridge.closeNativeMap(canvas.id);
            canvas.remove();
          }
        })()`;
        assert.equal(await evaluate(url, `
          ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(preview)})
        `, 15000), true, 'Expected C++ preview map pixels in Electron');
      }
      const imported = await evaluate(url, `
        ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(
          '(async () => { const data = await window.replaymod.loadDefaultLocationCsv(); ' +
          'return {name: data.sourceName, time: Array.from(data.timelineTimestamps.slice(0, 3)), points: Array.from(data.timelineCoordinates.slice(0, 6)), ' +
          'binary: data.timelineTimestamps instanceof Float64Array && data.timelineCoordinates instanceof Float64Array}; })()')
      `);
      if (djiFootprint) {
        assert.equal(imported.name, path.basename(djiFootprint));
        assert.equal(imported.binary, true);
      } else {
        assert.deepEqual(imported, { name: 'fixture.csv + photo.csv', time: [1, 1, 2].map(offset => (csvStart + offset) * 1000),
          points: [121, 31, 122, 32, 120, 30], binary: true });
      }
      await checkFootprintBridge(url, electron);
      owned = tree(processes(), npm.pid);
      assert(owned.some(row => row.command.endsWith(' --footprint-lod')), 'Expected the active footprint LOD session');
      const metricAndFlightCheck = `(async () => {
        const bridge = window.replaymod;
        const timestamps = Float64Array.of(1000, 2000);
        const coordinates = Float64Array.of(121, 31, 120, 30);
        const photos = Float64Array.of(2000);
        const query = {start: 1000, end: 2000, count: 8};
        const speed = await bridge.queryTimelineMetrics(100000, {...query, operation: 'speed'}, {timestamps, coordinates, photos});
        const counts = await bridge.queryTimelineMetrics(100000, {...query, operation: 'photoPixels'});
        const altitudes = Float64Array.of(100, 501), ground = Float64Array.of(0, 1);
        const selection = await bridge.processTrajectoryColumns({kind:'select',timestamps,start:1,duration:1});
        const merged = await bridge.processTrajectoryColumns({kind:'merge',raw:{timestamps,coordinates,altitudes},
          result:{videoStartSeconds:1,videoEndSeconds:2,pointCount:2,
            pointData:Float64Array.of(1,122,32,0,41,2,123,33,0,42),altitudePresent:Uint8Array.of(0)}});
        const packed = await bridge.detectFlights(crypto.randomUUID(), coordinates, timestamps, altitudes, ground, 100);
        const flight = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
        return {speed: speed.length, moving: speed.every(value => value > 0), photos: Array.from(counts),
          flightVersion: flight.getFloat64(0, true), resolved: flight.getFloat64(16, true), flying: flight.getFloat64(48, true), trips: flight.getFloat64(40, true),
          selection, merged: Array.from(merged.timeline.coordinates), headings: Array.from(merged.processed.altitudes)};
      })()`;
      const metricAndFlight = await evaluate(url, `
        ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(metricAndFlightCheck)})
      `);
      assert.deepEqual(metricAndFlight, {speed: 9, moving: true, photos: [0, 0, 0, 0, 0, 0, 0, 1], flightVersion: 2, resolved: 2, flying: 1, trips: 1,
        selection: [0, 2], merged: [122, 32, 123, 33], headings: [41, 42]});
      owned = tree(processes(), npm.pid);
      assert(owned.some(row => row.command.endsWith(' --timeline-metrics')), 'Expected the active timeline metrics session');
      if (checkNativeTrajectory) {
        const trajectoryCheck = `(async () => {
          const bridge = window.replaymod;
          const media = await bridge.loadCachedMedia();
          if (!Number.isFinite(media?.creationTimeSeconds)) throw new Error('Fixture has no creation time');
          const {durationSeconds, creationTimeSeconds} = media;
          const dataset = await bridge.loadDefaultLocationCsv();
          if (!Number.isSafeInteger(dataset.nativeDatasetId)) throw new Error('Expected resident trajectory dataset');
          const fit = (precision, sampleRateHz) => new Promise((resolve, reject) => {
            const started = performance.now();
            const progress = [];
            const unsubscribeProgress = bridge.onMediaGpsProgress(update => {
              if (update.id === 'native-fit-fixture') progress.push({ completed: update.completed, total: update.total });
            });
            const unsubscribe = bridge.onMediaGpsResult(update => {
              if (update.id !== 'native-fit-fixture') return;
              unsubscribe();
              unsubscribeProgress();
              if (update.error) { reject(new Error(update.error)); return; }
              const result = update.result;
              if (!Number.isSafeInteger(result.nativeDatasetId)) { reject(new Error('Expected resident fitted trajectory')); return; }
              bridge.releaseNativeDataset(result.nativeDatasetId);
              resolve({points: result.pointCount, windows: result.fittedWindows,
                start: result.videoStartSeconds, end: result.videoEndSeconds,
                constraints: result.attitudeConstraints,
                expected: Math.ceil((creationTimeSeconds + durationSeconds - creationTimeSeconds) * (precision === 'preview' ? 5 : Math.min(60, sampleRateHz))) + 1,
                progress, ms: performance.now() - started });
            });
            bridge.postMediaGps('native-fit-fixture', { sourcePath: media.sourcePath,
              creationTimeSeconds, offsetSeconds: 0, precision, sampleRateHz, datasetId: dataset.nativeDatasetId });
          });
          const result = await fit('export', 10);
          if (${Boolean(djiVideo)}) return result;
          const preview = await fit('preview');
          const highRate = await fit('export', 120);
          return { ...result, previewPoints: preview.points, highRatePoints: highRate.points, previewProgress: preview.progress };
        })()`;
        const result = await evaluate(url, `
          ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(trajectoryCheck)})
        `, djiVideo ? 30_000 : 15_000);
        assert.deepEqual(result.progress, Array.from({length: result.windows}, (_, index) => ({
          completed: index + 1, total: result.windows,
        })));
        if (djiVideo) {
          assert.equal(result.points, result.expected);
          assert(result.points > 1 && result.constraints > 0, 'Expected a track fitted with DJI orientation');
          console.log(`DJI IPC: ${result.points} points, ${result.constraints} attitude constraints, ${result.ms.toFixed(1)} ms from request to renderer result.`);
        } else {
          const { points, windows, start, end, previewPoints, highRatePoints } = result;
          assert.deepEqual({ points, windows, start, end, previewPoints, highRatePoints },
            { points: 21, windows: 1, start: 1577836800, end: 1577836802, previewPoints: 11, highRatePoints: 121 });
          assert.deepEqual(result.previewProgress, [{completed: 1, total: 1}]);
        }
      }
      if (checkExport) await checkTypedCsvExport(url, electron, profile, readLog, checkNativeTrajectory);
      await evaluate(url, `{
        const window = ${electron}.BrowserWindow.getAllWindows()[0];
        window.on('closed', () => process.mainModule.require('node:fs').writeFileSync(${JSON.stringify(path.join(profile, 'closed'))}, ''));
        setTimeout(() => window.close(), 100);
        true;
      }`);
    } else if (mode === 'Ctrl+C') {
      await evaluate(url, `{
        const fs = process.mainModule.require('node:fs');
        ${electron}.app.on('will-quit', () => fs.appendFileSync(${JSON.stringify(path.join(profile, 'quit'))}, 'quit'));
        true;
      }`);
      signalGroup(npm.pid, 'SIGINT');
    } else if (mode === 'app timeout') {
      await evaluate(url, `{
        const {app} = ${electron};
        app.on('will-quit', event => event.preventDefault());
        setTimeout(() => app.quit(), 100);
        true;
      }`);
    } else {
      // A stuck main thread cannot poll the quit request or run the app's timer.
      await evaluate(url, `setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000), 50); true`);
      await delay(250);
      signalGroup(npm.pid, 'SIGTERM');
    }
    await until('npm and the entire app tree to exit', () =>
      exited && !processes().some(row => row.group === forge.group || owned.some(process => process.pid === row.pid)),
    15000);
    assert.ifError(exited.error);
    if (mode === 'window') {
      assert.equal(exited.code, 0);
      assert(fs.existsSync(path.join(profile, 'closed')), 'The app window must close');
      assert.doesNotMatch(readLog(), /Timed out waiting for the desktop app to shut down/);
    }
    if (mode === 'Ctrl+C') {
      assert(exited.code === 130 || exited.signal === 'SIGINT', JSON.stringify(exited));
      assert(fs.existsSync(path.join(profile, 'quit')), 'Ctrl+C must reach Electron’s graceful quit path');
    }
    if (mode === 'app timeout') {
      assert.match(readLog(), /Timed out waiting for the desktop app to shut down/);
      assert(Date.now() - started >= 5500, 'The app should get the grace period');
    }
    if (mode === 'launcher timeout') {
      assert(exited.code === 143 || exited.signal === 'SIGTERM', JSON.stringify(exited));
      assert(Date.now() - started >= 7500, 'A stuck Electron process should get the grace period');
    }
    finished = true;
    console.log(`${mode}: launcher, Forge, Electron and helpers exited.`);
  } catch (error) {
    const remaining = forge ? processes().filter(row => row.group === forge.group || owned.some(process => process.pid === row.pid)) : [];
    throw new Error(`${mode}: ${error.message}\n${output}\n${readLog().slice(-6000)}\nRemaining processes: ${JSON.stringify(remaining)}`, {cause: error});
  } finally {
    if (!finished) {
      if (forge) signalGroup(forge.group, 'SIGKILL');
      if (npm.pid) signalGroup(npm.pid, 'SIGKILL');
    }
    fs.rmSync(profile, {recursive: true, force: true});
  }
}

(async () => {
  if (process.platform === 'win32') {
    assert(process.argv.slice(2).every(mode => mode === 'window'), 'Windows shutdown integration supports the window mode');
    await checkWindowsWindow();
    return;
  }
  assert(!processes().some(row => row.command.includes('electron-forge.js start') && row.command.includes(root)), 'Close the existing development session before running this integration test.');
  const modes = ['window', 'Ctrl+C', 'app timeout', 'launcher timeout'];
  const requested = process.argv.slice(2);
  assert(requested.every(mode => modes.includes(mode)), 'Unknown shutdown test mode');
  for (const mode of requested.length ? requested : modes) await check(mode);
})().catch(error => { console.error(error); process.exitCode = 1; });
