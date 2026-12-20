const {app, BrowserWindow} = require('electron');
const {mkdtempSync, rmSync, writeFileSync} = require('node:fs');
const path = require('node:path');
const os = require('node:os');

app.whenReady().then(async () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'replay-export-queue-'));
  let window;
  let failed = false;
  try {
    const {build} = await import('vite');
    const {default: react} = await import('@vitejs/plugin-react');
    const modulePath = file => JSON.stringify(path.resolve('apps/desktop/src/renderer', file).replaceAll('\\', '/'));
    const entry = path.join(temp, 'entry.jsx');
    writeFileSync(entry, `
      import {createElement, StrictMode} from ${JSON.stringify(require.resolve('react'))};
      import {createRoot} from ${JSON.stringify(require.resolve('react-dom/client'))};
      import {ExportWorkspace} from ${modulePath('features/export/OverlayExport.tsx')};
      import {releaseExportableDataset} from ${modulePath('features/export/exportDatasetPins.ts')};
      import {ReplayScene} from ${modulePath('render-engine/ReplayScene.ts')};

      window.checkExportQueue = async () => {
        const assert = (condition, message) => { if (!condition) throw Error(message); };
        const wait = async predicate => {
          const end = performance.now() + 5000;
          do {
            const value = predicate();
            if (value) return value;
            await new Promise(resolve => setTimeout(resolve, 20));
          } while (performance.now() < end);
          throw Error('Timed out: ' + predicate + ' ' + document.body.innerText);
        };
        const button = (label, parent = document) =>
          [...parent.querySelectorAll('button')].find(el => el.textContent === label && !el.disabled);
        const rows = () => [...document.querySelectorAll('.export-queue li')];
        const click = async (label, parent) => (await wait(() => button(label, parent))).click();
        const requests = [], releases = [], discarded = [], powerRequests = [];
        let finish, activeId, saveCount = 0;
        window.replaymod = {
          gpuExportAvailable: true, platform: 'win32', settings: {}, saveWorkspaceState: async () => {},
          setExportActive: active => powerRequests.push(active),
          selectExportDestination: async name => ({id: String(++saveCount), path: 'Output/' + name}),
          discardExportDestination: id => discarded.push(id),
          releaseNativeDataset: id => releases.push(id),
          onGpuExportProgress: () => () => {},
          runGpuExport: async (id, options, request, snapshot, estimate, destinationId) => {
            assert(!activeId, 'Export jobs overlapped');
            assert(powerRequests.length === 1 && powerRequests[0] === true, 'Sleep protection dropped during the queue');
            activeId = id;
            requests.push({options, request, snapshot, destinationId});
            try {
              const outcome = await new Promise(resolve => { finish = resolve; });
              if (outcome === 'fail') throw Error('fixture encoding failed');
              return outcome === 'cancel' ? null : {path: 'Output/actual.mp4', encoder: 'software'};
            } finally {
              activeId = null;
            }
          },
          cancelGpuExport: async id => { if (activeId === id) finish('cancel'); },
        };

        const scene = new ReplayScene();
        const root = createRoot(document.querySelector('#app'));
        const show = (name, id, range) => {
          const dataset = {nativeDatasetId: id, timeBounds: [1000, 11000]};
          const source = {sourceName: name, sourcePath: name, creationTimeSeconds: 1, durationSeconds: 10,
            tracks: [{kind: 'video', codec: 'h264', durationSeconds: 10, width: 1920, height: 1080}]};
          root.render(createElement(StrictMode, null, createElement(ExportWorkspace, {current: {dataset, movementDataset: dataset,
            range, scene, source, active: false, apiKey: '', mapLanguage: 'zh', mediaOffsetMs: 100,
            prepareExportDataset: async () => dataset}})));
        };
        const enqueue = async (name, id, range, showStats) => {
          show(name, id, range);
          await click('导出...');
          const dialog = await wait(() => document.querySelector('[role=dialog]'));
          const checks = [...dialog.querySelectorAll('input[type=checkbox]')];
          const map = checks.find(el => el.parentElement.textContent.includes('轨迹小地图'));
          const stats = checks.find(el => el.parentElement.textContent.includes('海拔'));
          if (map.checked) map.click();
          if (stats.checked !== showStats) stats.click();
          await click('加入队列', dialog);
          await wait(() => !document.querySelector('[role=dialog]'));
        };

        await enqueue('first.mp4', 10, [1200, 2200], true);
        await enqueue('second.mp4', 20, [2500, 3800], false);
        releaseExportableDataset(10);
        assert(releases.length === 0 && requests.length === 0 && powerRequests.length === 0,
          'Waiting job lost its trajectory, ran early or blocked sleep');
        await click('开始队列');
        await wait(() => requests.length === 1);
        await enqueue('third.mp4', 30, [4000, 5800], true);
        await enqueue('removed.mp4', 40, [5000, 7000], false);
        await click('移除', rows()[3]);
        await wait(() => rows().length === 3);
        assert(requests.length === 1 && discarded.includes('4'), 'Running job was interrupted or removed output was retained');
        finish('fail');
        await wait(() => requests.length === 2);
        assert(rows()[0].textContent.includes('fixture encoding failed') && releases[0] === 10, 'Failure or dataset cleanup missing');
        await click('取消', rows()[1]);
        await wait(() => requests.length === 3);
        assert(rows()[1].textContent.includes('已取消'), 'Cancellation missing');
        finish('success');
        await wait(() => rows()[2].textContent.includes('已完成') && powerRequests.length === 2);
        assert(powerRequests[1] === false, 'Sleep protection was not released after the queue');
        for (const [index, name, start] of [[0, 'first.mp4', 1200], [1, 'second.mp4', 2500], [2, 'third.mp4', 4000]]) {
          const item = requests[index];
          assert(item.request.sourcePath === name && item.options.start === start &&
            item.request.offsetSeconds === (start - 1100) / 1000 && item.destinationId === String(index + 1) &&
            item.snapshot?.trajectoryId === (index === 1 ? undefined : (index + 1) * 10),
            'Queued export did not retain its original inputs');
        }
        root.unmount();
      };
    `);
    const built = await build({configFile: false, plugins: [react()], logLevel: 'error', define: {'process.env.NODE_ENV': JSON.stringify('development')},
      build: {write: false, lib: {entry, name: 'ExportQueueCheck', formats: ['iife']}, target: 'esnext'}});
    const bundle = built[0].output.find(output => output.type === 'chunk').code;
    const page = path.join(temp, 'index.html');
    writeFileSync(page, `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'wasm-unsafe-eval'"></head><body><div id="app"></div></body></html>`);
    window = new BrowserWindow({show: false, webPreferences: {backgroundThrottling: false}});
    window.webContents.on('console-message', event => console.log(event.message));
    await window.loadFile(page);
    await window.webContents.executeJavaScript(bundle + '\n;void 0;');
    await window.webContents.executeJavaScript('window.checkExportQueue()');
    console.log('Export queue passed: ordering, frozen inputs, appending while running, removal, failure, cancellation and completion.');
  } catch (error) {
    console.error(error);
    failed = true;
  } finally {
    window?.destroy();
    rmSync(temp, {recursive: true, force: true, maxRetries: 3});
    app.exit(failed ? 1 : 0);
  }
});
