const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const ts = require('typescript');
const rangeModule = {exports: {}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/renderer/features/map/elevationRange.ts', 'utf8'), {
  compilerOptions: {module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022},
}).outputText, {exports: rangeModule.exports, Float32Array});
const {compressedRatio} = rangeModule.exports;
assert.equal(compressedRatio(0,9000),0);
assert.equal(compressedRatio(9000,9000),1);
assert.equal(compressedRatio(15000,9000),1);
assert(Math.abs(compressedRatio(4500,9000) - Math.pow(0.5,0.92)) < 1e-12);
assert(compressedRatio(1000,9000)>1000/9000, 'low values gain contrast');
assert(compressedRatio(1000,9000)-compressedRatio(0,9000)>compressedRatio(9000,9000)-compressedRatio(8000,9000), 'large values are compressed');
// Provider Water fills include a zoom-dependent pixel shift. It must be
// explicitly neutralized so all three geometry paths share one coastline.
const waterModule={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/renderer/features/map/water.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
}).outputText,{exports:waterModule.exports,require:()=>rangeModule.exports});
const paints=new Map(), added=[];
const waterMap={
  getStyle:()=>({layers:[{id:'Water',type:'fill',source:'planet','source-layer':'water',paint:{'fill-translate':{stops:[[0,[0,2]],[6,[0,3]],[14,[0,0]]]}}}]}),
  setLayoutProperty(){},setPaintProperty(id,name,value){paints.set(id+':'+name,value);},
  getLayer:()=>undefined,addLayer(layer){added.push(layer);}
};
waterModule.exports.restoreWaterLayers(waterMap);
assert.equal(JSON.stringify(paints.get('Water:fill-translate')),'[0,0]','provider pixel translation is removed');
assert.equal(paints.get('Water:fill-outline-color'),'rgba(0,0,0,0)','avoid a second outline');
assert.equal(added.length,1,'only one explicit coastline is drawn');
assert.equal(paints.get('Water:fill-opacity'),0.2+0.8*Math.pow(100/11000,0.92),'missing depth uses 100 m');
waterModule.exports.updateWaterOpacity({...waterMap,getLayer:()=>({})});
assert.equal(paints.get('Water:fill-opacity')[2],0,'GPU ocean is not darkened a second time');
console.log('Elevation passed: fixed normalized domains, mild gamma curve and provider water geometry.');
