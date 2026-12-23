const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const assert=require('node:assert/strict');
require('../load-typescript.cjs');
const {shiftVideoTimestamps}=require('../../packages/media/src/video-timestamps.ts');
function atom(type,...parts){const b=Buffer.concat(parts);const h=Buffer.alloc(8);h.writeUInt32BE(b.length+8);h.write(type,4);return Buffer.concat([h,b]);}
function dated(type,v=0){const p=Buffer.alloc(v?24:16);p[0]=v;if(v){p.writeBigUInt64BE(3900000000n,4);p.writeBigUInt64BE(3900000000n,12);}else{p.writeUInt32BE(3900000000,4);p.writeUInt32BE(3900000000,8);}return atom(type,p);}
function fixture(drop=false){const code=Buffer.alloc(4);code.writeInt32BE(1000);const mdat=atom('mdat',code,Buffer.from('DO NOT ALTER VIDEO AUDIO OR DJI PAYLOAD'));
 const h=Buffer.alloc(12);h.write('tmcd',8);
 const entry=Buffer.alloc(26);entry.writeUInt32BE(drop?1:0,12);entry.writeUInt32BE(25,16);entry.writeUInt32BE(1,20);entry[24]=25;
 const d=Buffer.alloc(8);d.writeUInt32BE(1,4);
 const sizes=Buffer.alloc(12);sizes.writeUInt32BE(4,4);sizes.writeUInt32BE(1,8);
 const offsets=Buffer.alloc(12);offsets.writeUInt32BE(1,4);offsets.writeUInt32BE(8,8);
 const table=atom('stbl',atom('stsd',d,atom('tmcd',entry)),atom('stsz',sizes),atom('stco',offsets));
 const media=atom('mdia',dated('mdhd'),atom('hdlr',h),atom('minf',table));
 return Buffer.concat([mdat,atom('moov',dated('mvhd'),atom('trak',dated('tkhd',1),media))]);}
async function checkMediaOrientationCache() {
 const {MediaOrientation, mediaFileRevision, mediaClockResidual}=require('../../apps/desktop/src/main/mediaOrientation.ts');
 const source={sourceName:'Fixture DJI', sourcePath:'fixture.mp4', isLikelyDji:true, djiMetadataTrackIndexes:[]};
 const info={size:1024,mtimeMs:234,ino:12};
 const revision=mediaFileRevision(source.sourcePath,info);
 assert.deepEqual(JSON.parse(revision),['fixture.mp4',1024,234,12]);
 assert.equal(mediaClockResidual([{size:100,containerTime:10,residualMs:700},{size:1024,containerTime:10,residualMs:-250}],1024,10),-250);
 assert.equal(mediaClockResidual([{size:1024,containerTime:10,residualMs:-250}],1024,11),0);
 const samples=[{timeSeconds:0,quaternion:[1,0,0,0]}];
 let reads=0;
 const loader=new MediaOrientation({
  read:async (namespace,key)=>{
   assert.equal(namespace,'snapshots');
   assert.equal(key,require('node:crypto').createHash('sha256').update(`dji-orientation-v1:${revision}`).digest('hex'));
   reads++;
   return samples;
  },
  write:async ()=>assert.fail('A cached orientation must not be rewritten'),
 },()=>assert.fail('A cached orientation must not start ExifTool'));
 const first=loader.get(source,revision);
 assert.strictEqual(loader.get(source,revision),first,'Concurrent callers share the pending cache read');
 assert.strictEqual(await first,samples);
 assert.deepEqual(await loader.get({...source,isLikelyDji:false},revision),[]);
 assert.equal(reads,1);
}
(async()=>{await checkMediaOrientationCache();const dir=fs.mkdtempSync(path.join(os.tmpdir(),'replay-alignment-test-'));try{
 const file=path.join(dir,'test.mp4'),before=fixture();fs.writeFileSync(file,before);
 const result=await shiftVideoTimestamps(file,-30);const after=fs.readFileSync(file);
 assert.equal(result.timecodeUpdated,true);assert.equal(after.length,before.length);assert.equal(after.readInt32BE(8),250);
 assert.deepEqual(after.subarray(12,8+4+'DO NOT ALTER VIDEO AUDIO OR DJI PAYLOAD'.length),before.subarray(12,8+4+'DO NOT ALTER VIDEO AUDIO OR DJI PAYLOAD'.length));
 assert.deepEqual(fs.readFileSync(result.backupPath),before);
 await shiftVideoTimestamps(file,30);assert.deepEqual(fs.readFileSync(file),before,'inverse offset restores every original byte');
 const bad=path.join(dir,'unsupported.mp4'),badBefore=fixture(true);fs.writeFileSync(bad,badBefore);
 await assert.rejects(()=>shiftVideoTimestamps(bad,-30),/时间码格式/);assert.deepEqual(fs.readFileSync(bad),badBefore);
 await assert.rejects(()=>shiftVideoTimestamps(file,NaN));await assert.rejects(()=>shiftVideoTimestamps(file,.5));
 console.log('Video timestamp shifting passed: date versions, timecode, byte preservation, backup and rejected format.');
}finally{fs.rmSync(dir,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1;});
