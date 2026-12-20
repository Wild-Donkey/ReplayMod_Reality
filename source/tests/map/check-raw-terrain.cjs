const os = require('node:os');
const {app,BrowserWindow} = require('electron');
const fs=require('node:fs'),path=require('node:path'),ts=require('typescript'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'../../apps/desktop/src/renderer');
const baseline = process.env.REPLAYMOD_BENCH_BASELINE;
const compile = source => ts.transpileModule(source, {
 compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
}).outputText;
const oldTerrain = baseline && Object.fromEntries(['terrainWaterMask','terrainExposure'].map(name => [
 name, compile(require('node:child_process').execFileSync('git', ['show',
  `${baseline}:source/apps/desktop/src/renderer/features/map/${name}.ts`], {encoding:'utf8'})),
]));
const sources={};
for(const file of ['features/map/RawTerrain','features/map/terrainExposure','features/map/terrainShaders','shared/gpu','shared/mapResource','features/map/elevation','features/map/water','features/map/elevationRange','features/map/terrainWaterMask','features/map/terrainTileClient']) sources[file]=ts.transpileModule(fs.readFileSync(path.join(root,file+'.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText.replace('import.meta.url','location.href');
sources['shared/elevationSource']=compile(fs.readFileSync(path.join(root,'../shared/elevationSource.ts'),'utf8'));
if (!app.commandLine.hasSwitch('user-data-dir')) {
 app.setPath('userData',fs.mkdtempSync(path.join(os.tmpdir(), 'replay-terrain-test-')));
}
app.whenReady().then(async()=>{
 const {startTerrainFixture,terrainWorkerFixture}=require('./fixtures/terrain-worker.cjs');
 const terrain=await startTerrainFixture();
 const window=new BrowserWindow({show:false,webPreferences:{contextIsolation:true,sandbox:true}});
 try {
  await window.loadURL(terrain.url);
  await window.webContents.executeJavaScript(fs.readFileSync(path.resolve(__dirname,'../../node_modules/maplibre-gl/dist/maplibre-gl.js'),'utf8'));
  const result=await window.webContents.executeJavaScript(`(async()=>{
   const queryTerrainTileForTest=(${terrainWorkerFixture})();
   const sources=${JSON.stringify(sources)},cache={};
   function load(id){
    if(id==='maplibre-gl')return window.maplibregl;
    if(id==='shared/displayHDR')return {getHDRState:()=>({active:true}),currentHDRHeadroom:()=>2.67,watchDisplayHDR:()=>()=>{}};
    if(cache[id])return cache[id];
    const exports=cache[id]={};
    new Function('exports','require',sources[id])(exports,name=>{
      if(name==='maplibre-gl')return window.maplibregl;
      if(name==='./terrainTileWorker.ts?worker&inline')return {default:class extends Worker {
       constructor(){ super('/terrain-worker.js',{type:'module'}); }
      },__esModule:true};
      const parts=id.split('/');parts.pop();for(const p of name.split('/')){if(p==='..')parts.pop();else if(p!=='.')parts.push(p);}return load(parts.join('/'));
    });return exports;
   }
   const {RawTerrain}=load('features/map/RawTerrain');
   const baseline=${JSON.stringify(oldTerrain || null)};
   let terrainBenchmark;
   if (baseline) {
    const old = name => {
     const exports = {};
     new Function('exports','require',baseline[name])(exports, () => load('features/map/elevationRange'));
     return exports;
    };
    const {maskTerrainWater} = old('terrainWaterMask');
    const {decodeElevation} = old('terrainExposure');
    const rings = [[[-40,-40],[40,-40],[40,40],[-40,40],[-40,-40]]];
    const tile = {z:0,x:0,y:0};
    const terrain = document.createElement('canvas');
    terrain.width = terrain.height = 512;
    const ctx = terrain.getContext('2d');
    const pixels = ctx.createImageData(512,512);
    for (let i=0;i<pixels.data.length;i+=4) {
     const code=145000+(i/4)%1200;
     pixels.data[i]=code>>16; pixels.data[i+1]=(code>>8)&255;
     pixels.data[i+2]=code&255; pixels.data[i+3]=255;
    }
    ctx.putImageData(pixels,0,0);
    const toPng = canvas => new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
    const image = new Uint8Array(await (await toPng(terrain)).arrayBuffer());
    const map = {getStyle:()=>({layers:[{type:'fill','source-layer':'water',source:'fixture'}]}),
     getSource:()=>true,isSourceLoaded:()=>true,
     querySourceFeatures:()=>[{geometry:{type:'Polygon',coordinates:rings},properties:{class:'lake'}}]};
    const oldJob = async () => {
     const start = performance.now();
     const bitmap = await createImageBitmap(new Blob([image]));
     const canvas = document.createElement('canvas');
     canvas.width = canvas.height = 512;
     const context = canvas.getContext('2d');
     try {context.drawImage(bitmap,0,0);} finally {bitmap.close();}
     const decoded = performance.now();
     const heights = decodeElevation(context.getImageData(0,0,512,512).data);
     const numeric = performance.now();
     await maskTerrainWater(map,canvas,tile,new AbortController().signal);
     const maskedAt = performance.now();
     const masked = await (await toPng(canvas)).arrayBuffer();
     const done = performance.now();
     if (heights.length !== 512*512 || !masked.byteLength) throw Error('Bad canvas benchmark result');
     return {total:done-start,decodeAndDraw:decoded-start,heightReadback:numeric-decoded,
      mask:maskedAt-numeric,pngEncode:done-maskedAt,pngBytes:masked.byteLength};
    };
    await queryTerrainTileForTest({kind:'prepare',request:{image,tile,ocean:false,mask:true},
      water:[{rings,ocean:false}]});
    const nativeJob = async () => {
     const start = performance.now();
     const {tile:output,stages} = await queryTerrainTileForTest({kind:'prepare',
      request:{image,tile,ocean:false,mask:true}},true);
     const total = performance.now()-start;
     if (output.numeric.length !== 512*512*2 ||
      !stages?.nativeStages.every(value=>Number.isFinite(value) && value>=0)) throw Error('Bad native benchmark result');
     const [pngDecode,rasterize,heightAndMask,prepareReply] = stages.nativeStages;
     return {total,pngDecode,rasterize,heightAndMask,prepareReply,
      wasmBoundary:stages.exchangeMs-pngDecode-rasterize-heightAndMask-prepareReply,
      resultCopy:stages.resultCopyMs,workerAndScheduling:total-stages.exchangeMs-stages.resultCopyMs,
      textureBytes:output.numeric.byteLength};
    };
    const typescript=[],native=[];
    for(let i=0;i<13;i++) {
     const before = i%2 ? null : await oldJob();
     const after = await nativeJob();
     const old = before ?? await oldJob();
     if(i){typescript.push(old);native.push(after);}
    }
    const medians = samples => Object.fromEntries(Object.keys(samples[0]).map(key=>{
     const values=samples.map(sample=>sample[key]).sort((a,b)=>a-b),mid=values.length/2;
     return [key,Math.round((values[mid-1]+values[mid])*500)/1000];
    }));
    terrainBenchmark = {inputPngBytes:image.byteLength,typescriptMs:medians(typescript),nativeMs:medians(native)};

   }
   const {mappedTerrainLuminance}=load('features/map/terrainExposure');
   const source=document.createElement('canvas');source.width=64;source.height=32;document.body.append(source);
   let repaints=0,failed=false,appearance=null;
   const layers=new Map();
   const map={getCanvas:()=>source,getStyle:()=>({layers:[]}),addLayer:l=>layers.set(l.id,l),getLayer:id=>layers.get(id),removeLayer:id=>layers.delete(id),getCenter:()=>({lng:0}),getZoom:()=>2,triggerRepaint:()=>repaints++};
   const raw=await RawTerrain.create(map,()=>{failed=true},value=>{appearance=value});
   const errors=[];raw.device.addEventListener('uncapturederror',e=>errors.push(e.error.message));
   const matrix=[2,0,0,0,0,-2,0,0,0,0,1,0,-1,1,0,1];
   const readHeights=async(target=raw)=>{
    const raw=target;
    const width=raw.canvas.width,height=raw.canvas.height,stride=Math.ceil(width*8/256)*256;const buffer=raw.device.createBuffer({size:stride*height,usage:9});const encoder=raw.device.createCommandEncoder();encoder.copyTextureToBuffer({texture:raw.heightTexture},{buffer,bytesPerRow:stride},[width,height]);raw.device.queue.submit([encoder.finish()]);await buffer.mapAsync(1);const packed=new Float32Array(buffer.getMappedRange()),values=[];for(let y=0;y<height;y++)for(let x=0;x<width;x++)values.push(packed[y*stride/4+x*2]);buffer.unmap();buffer.destroy();return values;
   };
   const half=value=>{const sign=(value&32768)?-1:1,exponent=(value>>10)&31,mantissa=value&1023;return sign*(exponent?2**(exponent-15)*(1+mantissa/1024):2**-14*mantissa/1024)};
   const linear=value=>value<=0.04045?value/12.92:((value+0.055)/1.055)**2.4;
   const readTone=async(full=false)=>{
    const texture=raw.device.createTexture({size:[64,32],format:'rgba16float',usage:17});
    const buffer=raw.device.createBuffer({size:512*32,usage:9}),encoder=raw.device.createCommandEncoder();
    const pass=encoder.beginRenderPass({colorAttachments:[{view:texture.createView(),loadOp:'clear',storeOp:'store',clearValue:[0,0,0,1]}]});pass.setPipeline(raw.tonePipeline);pass.setBindGroup(0,raw.toneBinding);pass.draw(3);pass.end();encoder.copyTextureToBuffer({texture},{buffer,bytesPerRow:512},[64,32]);raw.device.queue.submit([encoder.finish()]);await buffer.mapAsync(1);const pixels=new Uint16Array(buffer.getMappedRange());const value=linear(half(pixels[(16*64+32)*4]));let result=value;if(full){const values=[];for(let i=0;i<pixels.length;i+=4)values.push(linear(half(pixels[i])));result={minimum:Math.min(...values),maximum:Math.max(...values)};}buffer.unmap();buffer.destroy();texture.destroy();return result;
   };
   const addTile=(height,ocean=false,materials=[])=>{
    const heights=Array.isArray(height)?height:Array(4).fill(height);
    const numeric=Float32Array.from(heights.flatMap((value,i)=>[value,ocean||materials[i]===1?1:0]));
    raw.addTile({z:0,x:0,y:0,ocean,width:2,height:2,numeric});
   };
   const sample=async(height,ocean=false)=>{
    if(ocean)addTile(0,false,[1,1,1,1]);
    addTile(height,ocean);
    raw.render(matrix);await raw.device.queue.onSubmittedWorkDone();await new Promise(r=>setTimeout(r,30));
    for(let i=0;i<35;i++){raw.lastFrame=performance.now()-100;raw.render(matrix);}
    await raw.device.queue.onSubmittedWorkDone();
    return {height:(await readHeights())[16*64+32],black:ocean?raw.oceanBlack:raw.black,white:ocean?raw.oceanWhite:raw.white,targetBlack:ocean?raw.targetOceanBlack:raw.targetBlack,targetWhite:ocean?raw.targetOceanWhite:raw.targetWhite,expected:mappedTerrainLuminance(height,ocean?raw.oceanBlack:raw.black,ocean?raw.oceanWhite:raw.white,2.67),luminance:await readTone(),imageRevision:raw.imageRevision};
   };
   const plateau=await sample(4500.1);
   raw.lastMeter=-Infinity;const sea=await sample(-9000.1,true);
   const before=raw.imageRevision;raw.lastFrame=performance.now()-100;raw.render(matrix);const reuse=before===raw.imageRevision;
   await raw.device.queue.onSubmittedWorkDone();await new Promise(r=>setTimeout(r,30));
   const ocean=raw.tiles.get('true:0/0/0');ocean.texture.destroy();ocean.draws.forEach(draw=>draw.uniform.destroy());raw.tiles.delete('true:0/0/0');
   addTile([4000,5000,4000,5000]);
   raw.lastMeter=-Infinity;raw.render(matrix);await raw.device.queue.onSubmittedWorkDone();await new Promise(r=>setTimeout(r,30));
   for(let i=0;i<50;i++){raw.lastFrame=performance.now()-100;raw.render(matrix);}
   await new Promise(r=>setTimeout(r,150));raw.render(matrix);
   const ramp=await readTone(true);const rampRange=appearance.land;
   // A coarse ocean tile covering an estuary/lake must not determine shore
   // shape. The higher resolution surface material is authoritative.
   addTile(-100,true);
   raw.render(matrix);await raw.device.queue.onSubmittedWorkDone();
   const lakeProtected=(await readHeights())[16*64+32];
   addTile(20,false,[2,1,2,1]);
   raw.render(matrix);await raw.device.queue.onSubmittedWorkDone();
   const coast=await readHeights();const classification={lake:coast[16*64+8],ocean:coast[16*64+56],lakeProtected};
   await new Promise(resolve=>setTimeout(resolve,40));raw.lastMeter=-Infinity;raw.render(matrix);await raw.device.queue.onSubmittedWorkDone();await new Promise(resolve=>setTimeout(resolve,40));
   const metering={landBlack:raw.targetBlack,landCenter:(raw.targetBlack+raw.targetWhite)/2,oceanCenter:(raw.targetOceanBlack+raw.targetOceanWhite)/2};
   raw.dispose();
   // Exercise the real MapLibre tile scheduler/protocol and the presentation
   // bridge together, with deterministic local DEMs and no remote requests.
   const container=document.createElement('div');Object.assign(container.style,{width:'128px',height:'64px'});document.body.append(container);
   const liveMap=new window.maplibregl.Map({container,style:{version:8,sources:{},layers:[]},center:[0,0],zoom:1,attributionControl:false});
   await new Promise(resolve=>liveMap.once('load',resolve));
   const png=async(value)=>{
    const encoded=Math.round((value+10000)*10),canvas=document.createElement('canvas');canvas.width=canvas.height=16;const context=canvas.getContext('2d');const pixels=context.createImageData(16,16);
    for(let i=0;i<pixels.data.length;i+=4){pixels.data[i]=encoded>>16;pixels.data[i+1]=(encoded>>8)&255;pixels.data[i+2]=encoded&255;pixels.data[i+3]=255;}context.putImageData(pixels,0,0);return new Uint8Array(await (await new Promise(resolve=>canvas.toBlob(resolve))).arrayBuffer());
   };
   const landPNG=await png(4500.1),oceanPNG=await png(0);let requests=0;
   const {prepareTerrainTileInBackground,sampleTerrainTileInBackground}=load('features/map/terrainTileClient');
   const request={image:landPNG,tile:{z:0,x:0,y:0},ocean:false,mask:false};

   const cancelTileJob=new AbortController();
   const cancelledTileJob=prepareTerrainTileInBackground(request,undefined,cancelTileJob.signal).catch(error=>error.name);
   const otherJob=prepareTerrainTileInBackground(request,undefined,new AbortController().signal);
   cancelTileJob.abort();
   const tileCancellation=await cancelledTileJob;
   const tileHeight=(await otherJob).numeric[0];
   const sampledHeight=(await sampleTerrainTileInBackground(landPNG,Float64Array.of(0.5,0.5),new AbortController().signal))[0];
   const loadMapResource = async url => {
    requests++;const dataset=url.includes('ocean-rgb')?'ocean-rgb':'terrain-rgb-v2';
    return url.includes('tiles.json')?new TextEncoder().encode(JSON.stringify({tiles:['https://api.maptiler.com/tiles/'+dataset+'/{z}/{x}/{y}.png'],minzoom:0,maxzoom:2})):dataset==='ocean-rgb'?oceanPNG:landPNG;
   };
   const fetchResource=window.fetch.bind(window);
   window.fetch=async (url, options)=>{
    if(typeof url==='string' && url.startsWith('https://api.maptiler.com/tiles/')){
     options?.signal?.throwIfAborted();
     return new Response(await loadMapResource(url));
    }
    return fetchResource(url,options);
   };
   if (window.replaymod) throw new Error('The terrain fixture must exercise the browser fetch path');
   let liveRaw;const create=RawTerrain.create;RawTerrain.create=async(...args)=>{liveRaw=await create(...args);return liveRaw;};
   const controller=new AbortController();
   let protocol;const register=window.maplibregl.addProtocol;window.maplibregl.addProtocol=(name,handler)=>{if(name==='elevation-dem')protocol=handler;register(name,handler);};
   const elevation=load('features/map/elevation');
   const ground=Array.from(await elevation.sampleGroundElevations([[180,0],[-90,-90],[30,40]],'fixture',
    new AbortController().signal));
   const terrainErrors=[];
   liveMap.on('error',event=>terrainErrors.push(event.error.message));
   let activeRaw;
   await elevation.addElevationGlass(liveMap,'fixture',controller.signal,undefined,raw=>{activeRaw=raw;});
   for(let i=0;i<250;i++){if(liveRaw?.tiles.size && liveMap.areTilesLoaded())break;await new Promise(resolve=>setTimeout(resolve,20));}
   await new Promise(resolve=>setTimeout(resolve,100));
   const liveHeight=(await readHeights(liveRaw))[16*64+32];
   const integration={tiles:liveRaw.tiles.size,height:liveHeight,opacity:liveMap.getPaintProperty('elevation-glass','color-relief-opacity'),requests};
   const beforeFailure=requests;
   liveRaw.device.destroy();
   for(let i=0;i<250;i++){if(activeRaw===null)break;await new Promise(resolve=>setTimeout(resolve,20));}
   integration.removedSources=['elevation-glass','ocean-elevation-glass'].every(id=>!liveMap.getSource(id)&&!liveMap.getLayer(id));
   integration.rawCleared=activeRaw===null && !liveMap.getLayer('terrain-raw-presentation');
   integration.failureRequests=requests-beforeFailure;
   integration.terrainErrors=terrainErrors;
   controller.abort();liveMap.remove();container.remove();
   // Exercise shoreline material and cancellation with deterministic water geometry.
   let alpineRaw=null;const fakeSources=new Map(),fakeLayers=new Map();
   RawTerrain.create=async()=>{
    return {addTile:tile=>{alpineRaw=tile.numeric[272]},dispose(){}};
   };
   const waterLayer={id:'Water',type:'fill',source:'water-source','source-layer':'water'};
   const fakeMap={on(){},off(){},getZoom:()=>0,getStyle:()=>({layers:[waterLayer]}),getLayer:id=>fakeLayers.get(id),addSource:(id,source)=>fakeSources.set(id,source),addLayer:layer=>fakeLayers.set(layer.id,layer),setPaintProperty(){},getSource:id=>id==='water-source'?{}:fakeSources.get(id),isSourceLoaded:()=>true,
    querySourceFeatures:()=>[{geometry:{type:'Polygon',coordinates:[[[-90,-66.513260443],[90,-66.513260443],[90,66.513260443],[-90,66.513260443],[-90,-66.513260443]]]}}]};
   const lakeController=new AbortController();await elevation.addElevationGlass(fakeMap,'fixture',lakeController.signal);
   const lakeURL=fakeSources.get('elevation-glass').tiles[0].replace('{z}','0').replace('{x}','0').replace('{y}','0');
   const cancelledTile=new AbortController();
   const aborted=protocol({url:lakeURL},cancelledTile).catch(error=>error.name);
   cancelledTile.abort();
   const cancelled=await aborted;
   if(alpineRaw!==null)throw new Error('Aborted tile was published');
   const original=await protocol({url:lakeURL},lakeController);
   const rawBytes=new Uint8Array(original.data);
   const originalPngReused=rawBytes.length===landPNG.length && rawBytes.every((byte,i)=>byte===landPNG[i]);
   lakeController.abort();
   const closedTile=await protocol({url:lakeURL},new AbortController()).catch(error=>error.name);
   RawTerrain.create=async()=>{throw Error('GPU unavailable');};
   const initRequests=requests;
   const initError=await elevation.addElevationGlass(fakeMap,'fixture',new AbortController().signal)
    .catch(error=>({gpu:error instanceof elevation.TerrainGPUError,cause:error.cause.message}));
   const initNoRequests=requests===initRequests;
   return {plateau,sea,reuse,failed,errors,remainingLayers:layers.size,repaints,integration,ramp,rampRange,alpineRaw,originalPngReused,closedTile,initError,initNoRequests,classification,metering,cancelled,tileCancellation,tileHeight,sampledHeight,ground,terrainBenchmark};
  })()`);
  assert(result.integration.tiles>0,JSON.stringify(result));assert.equal(result.integration.opacity,0);assert.equal(result.integration.removedSources,true);assert.equal(result.integration.rawCleared,true);assert.equal(result.integration.failureRequests,0);assert.deepEqual(result.integration.terrainErrors,['GPU 地形渲染已停止']);assert(Math.abs(result.integration.height-4500.1)<0.01,JSON.stringify(result));
  assert.equal(result.cancelled,'AbortError','aborted tile does not reach the GPU publication queue');
  assert.equal(result.tileCancellation,'AbortError','a processing job can be abandoned');
  assert(Math.abs(result.tileHeight-4500.1)<0.001,'abandoning a job leaves the next worker request usable');
  assert(Math.abs(result.sampledHeight-4500.1)<1e-8,'native terrain PNG sampling preserves the encoded altitude');
  assert.deepEqual(result.ground,[4500.1,4500.1,4500.1],'flight ground sampling handles dateline and polar projections');
  assert(Math.abs(result.alpineRaw-4500.1)<0.001,'alpine water retains its surface altitude');
  assert.equal(result.originalPngReused,true,'the raw path reuses the original MapLibre tile');
  assert.equal(result.closedTile,'AbortError','closed terrain sessions reject tiles before downloading');
  assert.deepEqual(result.initError,{gpu:true,cause:'GPU unavailable'});
  assert.equal(result.initNoRequests,true,'GPU initialization failure starts no DEM requests');
  assert(result.sea.luminance<=0.007194409291082934,'ocean cannot exceed 8% sRGB gray');
  assert(Math.abs(result.metering.landBlack-20)<0.01,'GPU meters land independently');assert(Math.abs(result.metering.oceanCenter+100)<0.01,'GPU meters ocean independently');
  assert.equal(result.failed,false,JSON.stringify(result));assert.deepEqual(result.errors,[],JSON.stringify(result));
  assert(Math.abs(result.plateau.height-4500.1)<0.001,JSON.stringify(result));
  assert(Math.abs(result.sea.height+9000.1)<0.001,JSON.stringify(result));
  assert(result.plateau.targetBlack>4000&&result.plateau.targetWhite<5000,'plateau window follows regional heights');assert(result.sea.targetWhite< -8000,'ocean window follows regional depth');
  for(const scene of [result.plateau,result.sea])assert(Math.abs(scene.luminance-scene.expected)<0.002,JSON.stringify(result));
  assert.equal(result.repaints,6,'only tile arrivals trigger MapLibre repaint; tone adaptation does not');
  assert(result.classification.lakeProtected>4000,'coarse bathymetry cannot overwrite land');assert.equal(result.classification.lake,20,'inland lake retains its surface elevation');assert.equal(result.classification.ocean,-100,'actual ocean uses bathymetry');
  assert(result.ramp.minimum>=0.010022825574869039&&result.ramp.maximum<2.0,JSON.stringify(result));assert(result.ramp.maximum-result.ramp.minimum>.5);assert.deepEqual(result.rampRange,[4000,5000]);
  assert.equal(result.reuse,true,'exposure-only frames reuse the cached R32F viewport');assert.equal(result.remainingLayers,0);
  console.log('Raw terrain GPU passed:',JSON.stringify(result));
 } finally {window.destroy();terrain.close();}
 app.quit();
}).catch(error=>{console.error(error);app.exit(1)});
