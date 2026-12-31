const fs=require('node:fs'),vm=require('node:vm'),ts=require('typescript'),assert=require('node:assert/strict');
const mod={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/shared/basemapStyle.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,{exports:mod.exports});
const {BUILDING_HEIGHT_SCALE,ROAD_OPACITY_SCALE,isRoadLayer,buildingOpacity,stylePublicBasemap,addElevationBuildings}=mod.exports;
assert.equal(BUILDING_HEIGHT_SCALE,10);
assert.equal(ROAD_OPACITY_SCALE,0.36);
assert(isRoadLayer({id:'Road primary',type:'line',source:'planet','source-layer':'transportation'}));
assert(!isRoadLayer({id:'Rail',type:'line',source:'planet','source-layer':'transportation'}));
assert.equal(buildingOpacity[2][0],'*');
const layouts=new Map(),added=[];
const layers=[
  {id:'Road motorway',type:'line',source:'planet','source-layer':'transportation'},
  {id:'Road residential',type:'line',source:'planet','source-layer':'transportation'},
  {id:'Building',type:'fill-extrusion',source:'planet','source-layer':'building',minzoom:13},
  {id:'City label',type:'symbol',source:'planet','source-layer':'place'},
];
const map={getStyle:()=>({layers}),setLayoutProperty:(id,key,value)=>layouts.set(`${id}:${key}`,value),getLayer:()=>undefined,addLayer:(layer,before)=>added.push({layer,before})};
const native={exports:{}};
const elevation={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/shared/elevationSource.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,{exports:elevation.exports});
const photoStyle={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/shared/mapPhotoStyle.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,{exports:photoStyle.exports});
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/shared/nativeMapStyle.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,{exports:native.exports,require:id=>({'./basemapStyle':mod.exports,'./elevationSource':elevation.exports,'./mapPhotoStyle':photoStyle.exports})[id]});
const {nativeBasemapStyle}=native.exports;
const offline = native.exports.styleWithAnnotations(
  native.exports.offlineNativeBasemapStyle, {type:'FeatureCollection',features:[]});
assert.equal(offline.layers[0].type, 'background');
assert.equal(offline.sources['replaymod-annotations'].type, 'geojson');
assert.equal(Object.keys(offline.sources).length, 1);
const viewport = native.exports.styleWithNativeViewportOverlays(offline);
for (const id of ['replaymod-cursor', 'replaymod-flights', 'replaymod-airports']) {
  assert.equal(viewport.sources[id].type, 'geojson');
  assert(viewport.layers.some(layer => layer.source === id));
}
assert.equal(viewport.layers.find(layer => layer.id === 'replaymod-airports-icon').minzoom, native.exports.AIRPORT_MIN_ZOOM);
const provider={version:8,sources:{planet:{type:'vector',tiles:[]}},layers};
const localization={exports:{}};
vm.runInNewContext(ts.transpileModule(fs.readFileSync('apps/desktop/src/shared/mapLanguage.ts','utf8'),{
  compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
}).outputText,{exports:localization.exports});
const label={...layers[3],layout:{'text-field':['get','name']}};
const labelStyle={...provider,layers:[label]};
const translate=(language, locale)=> JSON.stringify(localization.exports.mapStyleWithLanguage(labelStyle,language,locale).layers[0].layout['text-field']);
assert.equal(translate('auto','zh-CN'),translate('zh','en-US'));
assert.equal(translate('auto','en-US'),translate('en','zh-CN'));
assert(translate('en','zh-CN').includes('name:en'));
assert.equal(translate('local','en-US'),JSON.stringify(['get','name']));
assert.equal(label.layout['text-field'][1],'name');
const poiStyle = {...provider, glyphs:'https://example.com/{fontstack}/{range}.pbf',
  layers:[...layers.slice(0, -1), {...label, layout:{...label.layout, 'text-font':['Noto Sans Bold']}}]};
const poi = mod.exports.pointOfInterestLabels(poiStyle);
assert.equal(poi.source, 'planet');
assert.equal(poi['source-layer'], 'poi');
assert.equal(poi.minzoom, 15);
assert.deepEqual(poi.layout['text-font'], ['Noto Sans Bold']);
assert.equal(poi.layout['text-allow-overlap'], undefined);
assert.equal(mod.exports.pointOfInterestLabels({...poiStyle, sources:{}}), undefined);
const localizedPoi = localization.exports.mapStyleWithLanguage({...poiStyle, layers:[poi]}, 'zh', 'en').layers[0];
assert.equal(JSON.stringify(localizedPoi.layout['text-field']), '["coalesce",["get","name:zh"],["get","name"]]');
const enabled=nativeBasemapStyle(provider,{roads:true,buildings:true,elevation:true},'fixture');
assert.equal(enabled.layers.find(layer=>layer.id==='Road motorway').layout.visibility,'none');
assert.equal(enabled.layers.find(layer=>layer.id==='road-composite-1').paint['line-opacity'],ROAD_OPACITY_SCALE);
assert.equal(enabled.layers.find(layer=>layer.id==='elevation-buildings').paint['fill-opacity'],buildingOpacity);
const relief=enabled.layers.find(layer=>layer.id==='replaymod-land-elevation');
assert.equal(relief.type,'color-relief');
assert.equal(relief.paint['color-relief-color'][2][0],'elevation');
assert.equal(enabled.sources[relief.source].encoding,'mapbox');
const ocean=enabled.layers.find(layer=>layer.id==='replaymod-ocean-depth');
assert.equal(ocean['source-layer'],'contour');
assert.equal(enabled.sources[ocean.source].type,'vector');
const water={id:'Water',type:'fill',source:'planet','source-layer':'water'};
const coastal=nativeBasemapStyle({...provider,layers:[water,...layers]},{roads:true,buildings:true,elevation:true},'fixture');
assert.equal(coastal.layers[coastal.layers.findIndex(layer=>layer.id===water.id)+1].id,ocean.id);
const waterPaint=coastal.layers.find(layer=>layer.id===water.id).paint;
assert.deepEqual(JSON.parse(JSON.stringify(waterPaint['fill-color'])), ['case',['==',['get','class'],'ocean'],'#141414','#000000']);
assert.equal(waterPaint['fill-opacity'][2], 1, 'ocean polygons cover gaps in the shallow-water contours');
assert(waterPaint['fill-opacity'][3]<.25, 'freshwater leaves the land elevation visible');
const shadow=nativeBasemapStyle({...provider,layers:[{...water,id:'Water shadow'},water,...layers]},
  {roads:true,buildings:true,elevation:true},'fixture');
assert.equal(shadow.layers.find(layer=>layer.id==='Water shadow').layout.visibility,'none');
const oceanColors=ocean.paint['fill-color'].slice(3).filter((_, index)=>index%2===1);
assert(oceanColors.every(color=>/^#([0-9a-f]{2})\1\1$/i.test(color) && parseInt(color.slice(1,3),16)<=20));
const disabled=nativeBasemapStyle(provider,{roads:false,buildings:false,elevation:false},'fixture');
assert.equal(disabled.layers.length,layers.length);
assert.equal(disabled.layers.find(layer=>layer.id==='Building').layout.visibility,'none');
assert.equal(disabled.layers.find(layer=>layer.id==='Road motorway').layout.visibility,'none');
assert.equal(layers[0].layout,undefined);
stylePublicBasemap(map);
assert.equal(layouts.get('Road motorway:visibility'),'none');
assert(addElevationBuildings(map));
assert.equal(layouts.get('Building:visibility'),'none');
assert.equal(added[0].layer.type,'fill');
assert.equal(added[0].layer['source-layer'],'building');
assert(!('fill-outline-color' in added[0].layer.paint));
assert.equal(added[0].layer.minzoom,7);
assert.equal(added[0].before,'City label');
const roads=enabled.layers.filter(layer=>layer.id.startsWith('road-composite-'));
assert.equal(roads.length,5);
assert.equal(roads[0].paint['line-color'],roads[1].paint['line-color']);
assert.equal(roads[1].paint['line-color'],roads[2].paint['line-color']);
assert(roads[0].paint['line-width'][4]>roads[1].paint['line-width'][4]);
assert(roads[1].paint['line-width'][4]>roads[2].paint['line-width'][4]);
assert(roads[2].paint['line-color']>roads[3].paint['line-color']);
assert(roads[3].paint['line-color']>roads[4].paint['line-color']);
console.log('Basemap style passed: dim achromatic roads, L1–L3 width hierarchy, L3–L5 brightness hierarchy and building shading.');
