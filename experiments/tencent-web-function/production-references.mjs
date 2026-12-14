import {spawn} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,stat,mkdtemp,writeFile,link,rm} from 'node:fs/promises';
import path from 'node:path';

const limit=4*1024*1024;
const problem=(code,status=400)=>Object.assign(new Error(code),{code,status});
const formats={'image/png':{decoder:'png',extension:'png'},'image/jpeg':{decoder:'mjpeg',extension:'jpg'}};
function dimensions(bytes,type){
  if(type==='image/png'){
    if(bytes.length<33||bytes.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||bytes.toString('ascii',12,16)!=='IHDR')return [];
    return [bytes.readUInt32BE(16),bytes.readUInt32BE(20)];
  }
  if(bytes[0]!==255||bytes[1]!==216)return [];
  for(let i=2;i+9<bytes.length;){
    if(bytes[i]!==255)return [];
    while(bytes[i]===255)i++;
    const tag=bytes[i++];
    if(tag===218||tag===217||i+7>bytes.length)return [];
    const length=bytes.readUInt16BE(i);if(length<2||i+length>bytes.length)return [];
    if([192,193,194].includes(tag)&&length>=8)return [bytes.readUInt16BE(i+5),bytes.readUInt16BE(i+3)];
    i+=length;
  }
  return [];
}
function normalize(binary,bytes,codec,output){
  // Decode one bounded still and copy only its pixels. EXIF, comments and GPS do not travel with the reference.
  return new Promise((resolve,reject)=>{
    const args=['-nostdin','-hide_banner','-v','error','-protocol_whitelist','pipe','-max_alloc','134217728',
      '-threads','1','-f','image2pipe','-c:v',codec,'-i','pipe:0','-map','0:v:0','-frames:v','1','-map_metadata','-1',
      '-filter_threads','1','-vf',"scale=w='min(2048,iw)':h='min(2048,ih)':force_original_aspect_ratio=decrease",
      '-c:v',codec,'-threads','1',...(codec==='mjpeg'?['-q:v','3']:['-compression_level','6']),
      '-f','image2','-update','1',output];
    const proc=spawn(binary,args,{windowsHide:true,stdio:['pipe','ignore','ignore']});
    const timer=setTimeout(()=>proc.kill(),22000);timer.unref();
    proc.once('error',e=>{clearTimeout(timer);reject(problem(e.code==='ENOENT'?'FFMPEG_UNAVAILABLE':'REFERENCE_INVALID',503));});
    proc.once('close',code=>{clearTimeout(timer);if(code===0)resolve();else reject(problem('REFERENCE_INVALID'));});
    proc.stdin.on('error',()=>{});proc.stdin.end(bytes);
  });
}
export function createReferenceStore({directory,ffmpeg='ffmpeg'}={}){
  let active=0;
  function folder(owner){
    if(!directory||!path.isAbsolute(directory))throw problem('PRODUCTION_STORAGE_UNCONFIGURED',503);
    if(!/^[a-f0-9]{64}$/.test(owner||''))throw problem('AUTH_REQUIRED',401);
    return path.join(directory,'references',owner);
  }
  async function resolve(owner,id){
    const base=folder(owner);
    if(typeof id!=='string'||!/^ref_[a-f0-9]{64}$/.test(id))throw problem('REFERENCE_NOT_FOUND',404);
    let meta;
    try{meta=JSON.parse(await readFile(path.join(base,id+'.json'),'utf8'));}
    catch(e){if(e.code==='ENOENT')throw problem('REFERENCE_NOT_FOUND',404);throw e;}
    if(!Object.hasOwn(formats,meta.contentType))throw problem('REFERENCE_INVALID');
    const file=path.join(base,id+'.'+formats[meta.contentType].extension);
    const info=await stat(file);
    if(!info.isFile()||info.size!==meta.size)throw problem('REFERENCE_NOT_FOUND',404);
    return {id,name:meta.name,contentType:meta.contentType,size:info.size,path:file};
  }
  async function stage(owner,{data,mime,name}={}){
    const base=folder(owner);
    if(!Object.hasOwn(formats,mime)||typeof name!=='string'||!name.trim()||name.length>180||typeof data!=='string'||
      data.length>4*Math.ceil(limit/3)||!data.length||data.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw problem('REFERENCE_INVALID');
    const bytes=Buffer.from(data,'base64'),[w,h]=dimensions(bytes,mime);
    if(bytes.length>limit||!w||!h||Math.min(w,h)*Math.min(1,2048/Math.max(w,h))<300||Math.max(w,h)>8192||w*h>20_000_000)throw problem('REFERENCE_SIZE_INVALID');
    if(active>=2)throw problem('REFERENCE_BUSY',429);
    active++;let tmp;
    try{
      await mkdir(base,{recursive:true,mode:0o700});
      const id='ref_'+createHash('sha256').update(bytes).digest('hex');
      try{const {path:_file,...existing}=await resolve(owner,id);return existing;}
      catch(e){if(e.code!=='REFERENCE_NOT_FOUND')throw e;}
      const files=await readdir(base);
      if(files.filter(n=>/^ref_.*\.json$/.test(n)).length>=256)throw problem('REFERENCE_QUOTA_REACHED',413);
      tmp=await mkdtemp(path.join(base,'.stage-'));
      const {decoder,extension}=formats[mime],file=path.join(tmp,'image.'+extension);
      await normalize(ffmpeg,bytes,decoder,file);
      const size=(await stat(file)).size;if(!size||size>8*1024*1024)throw problem('REFERENCE_SIZE_INVALID');
      const safeName=path.basename(name.replaceAll('\\','/')).replace(/[\x00-\x1f\x7f<>:"|?*]/g,'_').slice(0,100)||'参考图';
      const result={id,name:safeName,size,contentType:mime};
      const metaFile=path.join(tmp,randomUUID()+'.json');await writeFile(metaFile,JSON.stringify(result),{mode:0o600});
      for(const [from,to] of [[file,path.join(base,id+'.'+extension)],[metaFile,path.join(base,id+'.json')]]){
        try{await link(from,to);}catch(e){if(e.code!=='EEXIST')throw e;}
      }
      const {path:_file,...saved}=await resolve(owner,id);return saved;
    }finally{active--;if(tmp)await rm(tmp,{recursive:true,force:true});}
  }
  return {resolve,stage};
}
