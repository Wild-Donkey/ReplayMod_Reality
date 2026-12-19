const os = require('node:os');
const {app, BrowserWindow} = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const ts = require('typescript');

const userData = app.commandLine.hasSwitch('user-data-dir') ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'replay-building-test-'));
if (userData) app.setPath('userData', userData);
const root = path.resolve(__dirname, '../../apps/desktop/src/renderer/features/map');
const sources = Object.fromEntries(['BuildingHeightOverlay', 'BuildingRasterTiles', 'buildingRasterData', 'basemapStyle', 'nearestMapPoint'].map(name => [name,
  ts.transpileModule(fs.readFileSync(path.join(root, name === 'basemapStyle' ? '../../../shared/basemapStyle.ts' : name + '.ts'), 'utf8'), {
    compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true},
  }).outputText.replace('import.meta.url', 'location.href'),
]));

sources['../../../shared/basemapStyle'] = sources.basemapStyle;

sources['../../shared/geography'] = ts.transpileModule(fs.readFileSync(path.resolve(root, '../../shared/geography.ts'), 'utf8'), {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText;

sources['../../render-engine/MapFrameBarrier'] = ts.transpileModule(fs.readFileSync(path.resolve(root, '../../render-engine/MapFrameBarrier.ts'), 'utf8'), {compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022}}).outputText;

app.whenReady().then(async () => {
  const {default: Pbf} = await import('pbf');
  const makeTile = (zoom, tallHeight) => {
    const pbf = new Pbf();
    pbf.writeMessage(3, (_, layer) => {
      layer.writeStringField(1, 'building');
      for (const [left, top, right, bottom, heightIndex] of [
        [1200, 1770, 2220, 2200, 0],
        [1950, 1770, 2750, 2200, 0],
        [1950, 2280, 2250, 2500, 1],
      ]) {
        const [x1, y1, x2, y2] = [left, top, right, bottom].map(value => Math.round(value / 2 ** (14 - zoom)));
        layer.writeMessage(2, (_, feature) => {
          const zigzag = value => value >= 0 ? value * 2 : -value * 2 - 1;
          feature.writePackedVarint(2, [0, heightIndex]);
          feature.writeVarintField(3, 3);
          feature.writePackedVarint(4, [
            9, zigzag(x1), zigzag(y1),
            26, zigzag(x2 - x1), 0, 0, zigzag(y2 - y1), zigzag(x1 - x2), 0,
            15,
          ]);
        });
      }
      layer.writeStringField(3, 'height');
      for (const height of [3, tallHeight]) layer.writeMessage(4, (_, value) => value.writeVarintField(5, height));
      layer.writeVarintField(5, 4096);
      layer.writeVarintField(15, 2);
    });
    return [...pbf.finish()];
  };
  const tiles = {12: makeTile(12, 60), 13: makeTile(13, 5), 14: makeTile(14, 60)};
  const workerModules = new Map(['buildingRasterWorker', 'buildingRasterData', 'basemapStyle', 'elevationRange'].map(name => [name,
    ts.transpileModule(fs.readFileSync(path.join(root, name === 'basemapStyle' ? '../../../shared/basemapStyle.ts' : name + '.ts'), 'utf8'), {
      compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022},
    }).outputText,
  ]));
  const server = http.createServer((request, response) => {
    const script = workerModules.get(request.url.replace(/^\/(?:shared\/)?/, '').replace(/\.ts$/, ''));
    if (script) { response.setHeader('content-type', 'text/javascript'); response.end(script); }
    else response.end('<html></html>');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const window = new BrowserWindow({show: false, webPreferences: {backgroundThrottling: false}});
  let stage = 'loading the renderer';
  window.webContents.on('console-message', ({message}) => {
    if (message.startsWith('Building check: ')) stage = message;
  });
  const deadline = setTimeout(() => { console.error(`Building GPU check timed out: ${stage}`); app.exit(1); }, 20000);
  try {
    await window.loadURL(`http://127.0.0.1:${server.address().port}`);
    await window.webContents.executeJavaScript(fs.readFileSync(path.resolve(__dirname, '../../node_modules/maplibre-gl/dist/maplibre-gl.js'), 'utf8'));
    const result = await window.webContents.executeJavaScript(`(async () => {
      const sources = ${JSON.stringify(sources)}, loaded = {};
      function load(id) {
        if (id === 'maplibre-gl') return window.maplibregl;
        if (id === '../../shared/cache') return {cachedMapRequest: url => ({url})};
        id = id.startsWith('./') ? id.slice(2) : id;
        if (loaded[id]) return loaded[id];
        const exports = loaded[id] = {};
        new Function('exports', 'require', sources[id])(exports, load);
        return exports;
      }
      const {BuildingHeightOverlay} = load('BuildingHeightOverlay');
      const {findNearestMapPoint} = load('nearestMapPoint');
      const tiles = ${JSON.stringify(tiles)};
      const requested = new Set();
      const batches = [];
      window.replaymod = {
        listBuildingCache: async () => batches.map((_, index) => String(index)),
        readBuildingCache: async (_source, key) => batches[Number(key)],
        writeBuildingCache: async (_source, batch) => { batches.push(batch); return true; },
      };
      let online = true;
      maplibregl.addProtocol('building-fixture', async ({url}) => {
        const [zoom, x, y] = url.slice('building-fixture://'.length).split('/').map(Number);
        const center = 2 ** (zoom - 1);
        if (!online || x !== center || y !== center) return {data: new ArrayBuffer(0)};
        requested.add(zoom);
        return {data: new Uint8Array(tiles[zoom]).buffer};
      });
      const container = document.createElement('div');
      Object.assign(container.style, {position: 'relative', width: '256px', height: '128px'});
      document.body.append(container);
      const position = (x, y) => [
        x / (4096 * 16384) * 360,
        Math.atan(Math.sinh(-y / (4096 * 16384) * 2 * Math.PI)) * 180 / Math.PI,
      ];
      const map = new maplibregl.Map({
        container, center: position(2048, 2048), zoom: 14, pixelRatio: 1,
        style: {version: 8, sources: {}, layers: [{id: 'black', type: 'background', paint: {'background-color': '#000'}}]},
        canvasContextAttributes: {preserveDrawingBuffer: true},
      });
      await Promise.race([map.once('load'), new Promise((_, reject) => setTimeout(() => reject(new Error('Base map did not load')), 5000))]);
      console.info('Building check: base map loaded');
      let remembered = 0;
      window.addEventListener('building-cache-stats', event => { remembered = event.detail.features; });
      const style = {
        version: 8,
        sources: {planet: {type: 'vector', minzoom: 12, maxzoom: 14, tiles: ['building-fixture://{z}/{x}/{y}']}},
        layers: [{id: 'Building', type: 'fill', source: 'planet', 'source-layer': 'building'}],
      };
      const overlay = new BuildingHeightOverlay(map, style);
      const tileWorker = new Worker(new URL('/buildingRasterWorker.ts', location.href), {type:'module'});
      const tiny = await new Promise((resolve, reject) => {
        tileWorker.onerror = event => reject(new Error(event.message));
        tileWorker.onmessage = ({data}) => {
          const pixels = data.tiles[0].pixels;
          const values = [];
          if (pixels) for (let i = 0; i < pixels.length; i += 4) {
            if (pixels[i + 2]) values.push({height: pixels[i] * 256 + pixels[i + 1], coverage: pixels[i + 2]});
          }
          resolve(values);
        };
        const rings = [[[.03,-.03],[.03004,-.03],[.03004,-.03004],[.03,-.03004],[.03,-.03]]];
        tileWorker.postMessage({revision: 1, tiles: [{z:13,x:4096,y:4096}],
          features: [{type:'Feature', properties:{height:60}, geometry:{type:'Polygon', coordinates:rings}}]});
      }).finally(() => tileWorker.terminate());
      console.info('Building check: waiting for initial mask');
      const snapshot = document.createElement('canvas');
      snapshot.width = 256;
      snapshot.height = 128;
      const context = snapshot.getContext('2d', {willReadFrequently: true});
      const sample = () => {
        map.redraw();
        context.drawImage(map.getCanvas(), 0, 0);
        return [[1750, 2048], [2048, 2048], [2400, 2048], [2048, 2400], [2048, 1650]].map(([x,y]) => {
          const point = map.project(position(x,y));
          return context.getImageData(point.x, point.y, 1, 1).data[0];
        });
      };
      const until = async (condition, active = overlay) => {
        for (let i = 0; i < 150; i++) {
          if (condition()) return;
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        const dimensions = canvas => [canvas.width, canvas.height];
        throw new Error('Building mask did not settle: ' + JSON.stringify({remembered, loaded:active.map.loaded(), base:dimensions(map.getCanvas()), mask:dimensions(active.map.getCanvas()), pixels:sample()}));
      };
      await until(() => remembered >= 3 && overlay.map.loaded() && sample()[0] > 0);
      if (!await overlay.waitForFrame(AbortSignal.timeout(5000))) throw Error("Building capture barrier failed");
      const current = sample();
      console.info('Building check: switching tile levels');
      map.jumpTo({zoom: 13});
      await until(() => requested.has(13) && overlay.map.loaded() && sample()[3] > 0);
      if (!await overlay.waitForFrame(AbortSignal.timeout(5000))) throw Error("Intermediate raster tiles did not settle");
      const intermediate = sample();
      map.jumpTo({zoom: 12});
      await until(() => requested.has(12) && overlay.map.loaded() && sample()[3] > 0);
      if (!await overlay.waitForFrame(AbortSignal.timeout(5000))) throw Error("Coarse raster tiles did not settle");
      const coarse = sample();
      map.jumpTo({zoom: 11});
      await until(() => overlay.map.loaded() && sample()[3] > 0);
      if (!await overlay.waitForFrame(AbortSignal.timeout(5000))) throw Error("Cached raster tiles did not settle");
      const cached = sample();
      const rasterMode = !overlay.vectorVisible && [...overlay.raster.cache.values()].some(tile => tile.texture);
      const maskRevision = overlay.maskRevision;
      map.jumpTo({center: position(2096, 2048), bearing: 25});
      const rasterMoved = sample();
      const noSynchronousMask = overlay.maskRevision === maskRevision;
      map.jumpTo({center: position(2048, 2048), bearing: 0});
      const nearCenter = map.getCenter();
      map.jumpTo({zoom: 6});
      const far = sample();
      map.jumpTo({center: [10, 10]});
      const farCameraHeld = overlay.map.getCenter().lng === nearCenter.lng;
      map.jumpTo({center: nearCenter, zoom: 11});
      await until(() => overlay.map.loaded() && sample()[3] > 0);
      const returned = sample();
      overlay.setVisible(false);
      const hidden = sample();
      overlay.setVisible(true);
      const restored = sample();
      overlay.updateMemoryLimit(0);
      map.jumpTo({zoom: 14});
      await until(() => overlay.map.loaded() && sample()[3] > 0);
      const withoutCache = sample();
      const vectorMode = overlay.vectorVisible;
      overlay.dispose();
      const disposed = sample();
      online = false;
      map.jumpTo({zoom: 11});
      const reopened = new BuildingHeightOverlay(map, style);
      console.info('Building check: restoring offline cache');
      if (!await reopened.waitForFrame(AbortSignal.timeout(5000), true)) throw Error("Restored building capture barrier failed");
      await until(() => remembered >= 3 && sample()[3] > 0, reopened);
      const reopenedOffline = sample();
      reopened.dispose();
      map.jumpTo({center:[180.01,30],zoom:14,bearing:47,pitch:45});
      const hitPoint=map.project([180.01,30]);
      const nearest=findNearestMapPoint(map,{x:hitPoint.x+6,y:hitPoint.y-5},{footprintCoordinates:[-179.99,30],footprintTimestamps:[1000],photoCoordinates:[],photoTimestamps:[]});
      map.addSource('annotation-pick-fixture',{type:'geojson',data:{type:'Feature',properties:{id:'sample-route'},geometry:{type:'LineString',coordinates:[[180.009,30],[180.011,30]]}}});
      map.addLayer({id:'annotation-pick-fixture',type:'line',source:'annotation-pick-fixture',paint:{'line-width':3,'line-opacity':0}});
      const annotationAtPointer=()=>map.queryRenderedFeatures([[hitPoint.x-5,hitPoint.y-5],[hitPoint.x+5,hitPoint.y+5]],{layers:['annotation-pick-fixture']})[0]?.properties?.id;
      for (let attempt=0;attempt<40&&!annotationAtPointer();attempt++) {
        map.redraw();
        await new Promise(resolve=>setTimeout(resolve,25));
      }
      const annotation=annotationAtPointer();
      map.remove();
      return {current, intermediate, coarse, cached, rasterMode, rasterMoved, noSynchronousMask, far, farCameraHeld, returned, hidden, restored, withoutCache, vectorMode, disposed, reopenedOffline, nearest, annotation, tiny};
    })()`);
    assert(Math.abs(result.current[0] - 18) <= 1, 'original opacity for a low building');
    assert(Math.abs(result.current[3] - 87) <= 1, 'original opacity for a tall building');
    assert.equal(result.current[4], 0, 'background stays transparent');
    assert.deepEqual(result.current.slice(0, 3), Array(3).fill(result.current[0]), 'overlap keeps the same brightness as either single footprint');
    for (const [name, values] of Object.entries({intermediate: result.intermediate, coarse: result.coarse})) {
      assert(values.every((value, index) => Math.abs(value - result.current[index]) <= 3),
        name + ': world tiles preserve building shade ' + JSON.stringify({values, vector: result.current}));
    }
    assert(result.cached.slice(0, 3).every(value => Math.abs(value - result.current[0]) <= 3));
    assert(result.cached[3] >= 65 && result.cached[3] <= result.current[3],
      'at coarser resolution the tower retains its shade, reduced by its fractional coverage');
    assert.equal(result.cached[4], 0);
    assert.equal(result.rasterMode, true, 'intermediate zooms sample height tiles and hide the vector mask');
    assert.equal(result.noSynchronousMask, true, 'panning and rotating the bitmap layer do not synchronously render an overlay map');
    assert(result.rasterMoved[3] > 45, 'world tile remains aligned with a rotated camera');
    assert.equal(result.vectorMode, true, 'near-view zoom returns to vector detail');
    assert(result.tiny.length > 0 && result.tiny.every(pixel => pixel.height === 600 && pixel.coverage < 64),
      'a footprint smaller than a supersample retains its height and fractional coverage');
    assert.deepEqual(result.far, [0, 0, 0, 0, 0], 'buildings are hidden below the display minimum zoom');
    assert.equal(result.farCameraHeld, true, 'a distant pan leaves the building camera idle');
    assert.deepEqual(result.returned, result.cached, 'buildings recover when returning to the visible zoom range');
    assert.deepEqual(result.hidden, [0, 0, 0, 0, 0]);
    assert.deepEqual(result.restored, result.cached);
    assert.deepEqual(result.withoutCache, result.current, 'the active provider footprints render with no memory budget');
    assert.deepEqual(result.disposed, result.hidden);
    assert.deepEqual(result.reopenedOffline, result.cached, 'saved footprints restore without provider tiles');
    assert.deepEqual(result.nearest,{timestamp:1000,coordinate:[-179.99,30]},'CPU picker hits the repeated world on a pitched and rotated map');
    assert.equal(result.annotation,'sample-route','MapLibre can still pick an annotation when the visible Deck layer owns drawing');
    console.log('Building composite passed:', result);
  } finally {
    clearTimeout(deadline);
    window.destroy();
    server.close();
  }
  app.quit();
}).catch(error => {
  console.error(error);
  app.exit(1);
});
if (userData) app.on('quit', () => fs.rmSync(userData, {recursive: true, force: true}));
