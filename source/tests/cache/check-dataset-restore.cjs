const assert=require('node:assert/strict');
require('../load-typescript.cjs');
const {restoreDataset}=require('../../apps/desktop/src/main/restoreDataset.ts');
(async()=>{
 const original={mainFilePath:'/data/original.csv',photoFilePath:'/data/photos.csv'},newest={mainFilePath:'/data/newest.csv',photoFilePath:null};
 const reads=[];let scans=0,latest=newest;
 const present=new Set([original.mainFilePath,original.photoFilePath,newest.mainFilePath]);
 const io={exists:async p=>present.has(p),latest:async()=>{scans++;return latest;},cached:async()=> 'snapshot',read:async(...p)=>{reads.push(p);return p[0];}};
 assert.equal(await restoreDataset(original,'key',io),original.mainFilePath);assert.equal(scans,0,'A newer CSV must not override an available selection');
 present.delete(original.photoFilePath);
 assert.equal(await restoreDataset(original,'key',io),original.mainFilePath);assert.deepEqual(reads.at(-1),[original.mainFilePath,null]);assert.equal(scans,0);
 present.delete(original.mainFilePath);
 assert.equal(await restoreDataset(original,'key',io),newest.mainFilePath);assert.equal(scans,1,'Missing primary file falls back to the newest CSV, ahead of stale cache');
 assert.equal(await restoreDataset(undefined,undefined,io),newest.mainFilePath);
 latest=null;assert.equal(await restoreDataset(original,'key',io),'snapshot');
 await assert.rejects(restoreDataset(original,undefined,io),/未找到可用 CSV/);
 assert.equal(await restoreDataset(undefined,undefined,io),null);
 console.log('Dataset restore passed: stable existing source, latest-CSV fallback, optional photos and cache fallback.');
})().catch(e=>{console.error(e);process.exitCode=1;});
