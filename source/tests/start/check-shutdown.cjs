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

async function check(mode) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-shutdown-test-'));
  const config = path.join(profile, '.config');
  const logRoot = process.platform === 'darwin' ? path.join(profile, 'Library', 'Application Support') : config;
  const log = path.join(logRoot, 'ReplayMod Reality', 'desktop-start.log');
  if (mode === 'window') {
    const footprint = path.join(profile, 'fixture.csv');
    const photo = path.join(profile, 'photo.csv');
    fs.writeFileSync(footprint, 'dataTime,longitude,latitude,stepType\n2,120,30,0\n1,121,31,0\n');
    fs.writeFileSync(photo, 'dataTime,longitude,latitude\n1,122,32\n');
    const appData = path.dirname(log);
    fs.mkdirSync(appData, { recursive: true });
    fs.writeFileSync(path.join(appData, 'user-archive.json'), JSON.stringify({
      format: 'replaymod.user-archive',
      version: 1,
      settings: { maptilerApiKey: '' },
      workspace: {},
      services: {},
      lastDatasetSource: { mainFilePath: footprint, photoFilePath: photo },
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
            'return Boolean(window.replaymod.nativeMapTransport && canvas?.getContext("2d")?.getImageData(0, 0, 1, 1).data[3]); })()')
        `), 20000);
        assert(tree(processes(), npm.pid).some(row => row.command.includes('interactive-map-mac --interactive-map')),
          'Expected the C++ map subprocess');
        const preview = `(async () => {
          const bridge = window.replaymod;
          const canvas = document.createElement('canvas');
          canvas.id = 'replay-map-preview-fixture';
          document.body.append(canvas);
          try {
            if (!bridge.nativeMapTransport || !await bridge.openNativeMap(canvas.id, 64, 64,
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
      assert.deepEqual(imported, { name: 'fixture.csv + photo.csv', time: [1000, 1000, 2000],
        points: [121, 31, 122, 32, 120, 30], binary: true });
      await checkFootprintBridge(url, electron);
      owned = tree(processes(), npm.pid);
      assert(owned.some(row => row.command.endsWith(' --footprint-lod')), 'Expected the active footprint LOD session');
      const metricCheck = `(async () => {
        const bridge = window.replaymod;
        const timestamps = Float64Array.of(1000, 2000);
        const coordinates = Float64Array.of(121, 31, 120, 30);
        const photos = Float64Array.of(2000);
        const query = {start: 1000, end: 2000, count: 8};
        const speed = await bridge.queryTimelineMetrics(100000, {...query, operation: 'speed'}, {timestamps, coordinates, photos});
        const counts = await bridge.queryTimelineMetrics(100000, {...query, operation: 'photoPixels'});
        return {speed: speed.length, moving: speed.every(value => value > 0), photos: Array.from(counts)};
      })()`;
      const metrics = await evaluate(url, `
        ${electron}.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(metricCheck)})
      `);
      assert.deepEqual(metrics, {speed: 9, moving: true, photos: [0, 0, 0, 0, 0, 0, 0, 1]});
      owned = tree(processes(), npm.pid);
      assert(owned.some(row => row.command.endsWith(' --timeline-metrics')), 'Expected the active timeline metrics session');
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
