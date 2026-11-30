// Build-time only: bundle the interpreter and libraries, never model files.
const fs=require('node:fs'),path=require('node:path'),{execFileSync}=require('node:child_process');
const runtime=path.resolve(process.argv[2]||path.resolve(__dirname,'../../../.tools/qwen'));
const target=path.resolve(process.argv[3]||path.resolve(__dirname,'../../../.tools/speech-runtime'));
const windows=process.platform==='win32';
const venvPython=path.join(runtime,windows?'venv/Scripts/python.exe':'venv/bin/python');
if(!fs.existsSync(venvPython))throw Error('Missing speech runtime. Run npm run setup:speech before packaging.');
const pythonRoot=windows
 ?fs.realpathSync(execFileSync(venvPython,['-c','import sys; print(sys.base_prefix)'],{encoding:'utf8'}).trim())
 :path.dirname(path.dirname(fs.realpathSync(venvPython)));
fs.rmSync(target,{recursive:true,force:true});fs.mkdirSync(target,{recursive:true});
const options={recursive:true,verbatimSymlinks:true,filter:file=>!file.endsWith('.pyc')&&path.basename(file)!=='__pycache__'};
fs.cpSync(pythonRoot,path.join(target,'python'),options);
if(windows){
 fs.cpSync(path.join(runtime,'venv/Lib/site-packages'),path.join(target,'python/Lib/site-packages'),options);
 execFileSync(path.join(target,'python/python.exe'),['-B','-I','-c','from qwen_asr import Qwen3ASRModel, Qwen3ForcedAligner; import soundfile; print("Bundled Windows speech runtime verified.")'],{stdio:'inherit'});
 return;
}
fs.cpSync(path.join(runtime,'venv/lib/python3.11/site-packages'),path.join(target,'site-packages'),options);
// The bundled interpreter uses its own relative stdlib and the bundled site-packages.
execFileSync(path.join(target,'python/bin/python3.11'),['-c','import mlx.core, mlx_audio.stt, soundfile; print("Bundled speech runtime verified; no models included.")'],{env:{...process.env,PYTHONPATH:path.join(target,'site-packages'),HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1'},stdio:'inherit'});
