const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const ts = require('typescript');

const root = path.resolve(__dirname, '../../../apps/desktop/src/renderer/features/map');
const script = ts.transpileModule(fs.readFileSync(path.join(root, 'terrainTileWorker.ts'), 'utf8'), {
  compilerOptions: {module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022},
}).outputText.replace('from "./terrainEngine.wasm?url&inline"', 'from "./terrain-engine-url.js"');

async function startTerrainFixture() {
  const server = http.createServer((req, res) => {
    switch (req.url) {
      case '/terrain-worker.js':
        res.setHeader('Content-Type', 'text/javascript');
        return res.end(script);
      case '/terrain-engine-url.js':
        res.setHeader('Content-Type', 'text/javascript');
        return res.end('export default "/terrain.wasm";');
      case '/terrain.wasm':
        res.setHeader('Content-Type', 'application/wasm');
        return res.end(fs.readFileSync(path.join(root, 'terrainEngine.wasm')));
      default:
        res.setHeader('Content-Type', 'text/html');
        return res.end('<html></html>');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {url: 'http://127.0.0.1:' + server.address().port, close: () => server.close()};
}

// Runs in the sandboxed renderer without a preload bridge or native subprocess.
function terrainWorkerFixture() {
  const worker = new Worker('/terrain-worker.js', {type: 'module'});
  return async (query, profile) => await new Promise((resolve, reject) => {
    worker.onmessage = ({data}) => {
      if (data.error) reject(new Error(data.error));
      else resolve(profile ? {tile: data.result, stages: data.stages} : data.result);
    };
    worker.onerror = reject;
    worker.postMessage({query, profile});
  });
}

module.exports = {startTerrainFixture, terrainWorkerFixture};
