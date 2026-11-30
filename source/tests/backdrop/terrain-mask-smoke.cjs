const {app, BrowserWindow} = require('electron');
app.whenReady().then(async()=>{
 const {startTerrainFixture,terrainWorkerFixture}=require("../map/fixtures/terrain-worker.cjs");
 const terrain=await startTerrainFixture();
 const window = new BrowserWindow({show:false,webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
 try {
  await window.loadURL(terrain.url);
  const result = await window.webContents.executeJavaScript(`(async()=>{
   const queryTerrainTileForTest=(${terrainWorkerFixture})();
   const canvas=document.createElement('canvas');canvas.width=8;canvas.height=8;
   const tile={z:0,x:0,y:0};
   const ctx=canvas.getContext('2d');
   const apply=async(rings,ocean=false)=>{
    ctx.fillStyle=ocean?'rgb(1,95,144)':'rgb(2,54,104)';
    ctx.fillRect(0,0,8,8);
    const image=await new Promise(resolve=>canvas.toBlob(resolve));
    const {width,height,numeric}=await queryTerrainTileForTest({kind:'prepare',
      request:{image:new Uint8Array(await image.arrayBuffer()),tile,ocean,mask:true},water:[{rings,ocean}]});
    if(width!==8||height!==8||numeric.length!==8*8*2)throw new Error('Invalid float texture');
    return numeric;
   };
   const polygon=[
    [[-90,-66.513260443],[90,-66.513260443],[90,66.513260443],[-90,66.513260443],[-90,-66.513260443]],
    [[-45,-40.97989807],[45,-40.97989807],[45,40.97989807],[-45,40.97989807],[-45,-40.97989807]]
   ];
   const land=await apply(polygon),ocean=await apply(polygon,true);
   const height=(values,x,y)=>values[(y*8+x)*2];
   return {land:[height(land,0,0),height(land,2,3),height(land,3,3)],
    ocean:[height(ocean,0,0),height(ocean,2,3),height(ocean,3,3)],
    coastValues:[...new Set(ocean.filter((_,i)=>i%2===0))].sort((a,b)=>a-b)};
  })()`);
  const assert=require('node:assert/strict');
  assert.deepEqual(result.land,[4500,4500,4500],'inland lakes and islands retain their original heights');
  assert.deepEqual(result.ocean,[0,-1000,0],'bathymetry is limited to ocean coverage and preserves islands');
  assert.deepEqual(result.coastValues,[-1000,0],'coastal masking does not invent intermediate elevations');
  console.log('Terrain water mask passed:',result);
 }finally{window.destroy();terrain.close();}
 app.quit();
}).catch(error=>{console.error(error);app.exit(1);});
