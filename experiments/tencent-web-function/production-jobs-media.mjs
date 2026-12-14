import {createReadStream,createWriteStream} from 'node:fs';
import {mkdir,mkdtemp,open,rename,rm,stat,statfs,writeFile} from 'node:fs/promises';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {isIP} from 'node:net';
import {randomUUID} from 'node:crypto';
import path from 'node:path';

const exec=promisify(execFile);
export const MAX_CLIP_BYTES=128*1024*1024;
const MAX_PACK_BYTES=2*1024*1024*1024;

// MP4 and CDN references published on https://kling.ai/quickstart/klingai-video-3-omni-model-user-guide .
function permittedHost(name,hosts){
  return name==='ali.a.yximgs.com'||/^[a-z0-9-]+-kling\.klingai\.com$/.test(name)||
    /^static--?\d+\.klingai-cdn-aws\.com$/.test(name)||hosts.includes(name);
}
async function verifyDuration(ffmpeg,file,stream,seconds){
  const {stdout}=await exec(ffmpeg,['-nostdin','-v','error','-xerror','-protocol_whitelist','file','-i',file,
    '-map','0:'+stream+':0','-t',String(seconds),'-f','null','-','-progress','pipe:1','-nostats'],
    {timeout:120000,windowsHide:true,maxBuffer:256*1024});
  const value=Array.from(stdout.matchAll(/^out_time_us=(\d+)\s*$/gm),m=>Number(m[1])).at(-1);
  if(!Number.isFinite(value)||value/1000000<seconds-0.045)throw new Error('NATIVE_CLIP_TOO_SHORT');
}
export async function checkDelivery({directory,ffmpeg,shots,episode,sampleFile,sampleShot}){
  const free=await statfs(directory);
  const required=shots.reduce((sum,s)=>sum+s.duration,0)*(episode?4:1)*1024*1024+16*1024*1024;
  if(Number(free.bavail)*Number(free.bsize)<required)throw new Error('PRODUCTION_STORAGE_FULL');
  const probe=path.join(directory,'.write-'+randomUUID());
  await writeFile(probe,'',{flag:'wx',mode:0o600});await rm(probe);
  if(episode){
    try{
      const result=await exec(ffmpeg||'ffmpeg',['-hide_banner','-encoders'],{timeout:8000,windowsHide:true,maxBuffer:1024*1024});
      if(!/\blibx264\b/.test(result.stdout)||!/\baac\b/.test(result.stdout))throw new Error();
    }catch{throw new Error('FFMPEG_UNAVAILABLE');}
    if(sampleFile){try{
      await verifyDuration(ffmpeg,sampleFile,'v',sampleShot.duration);
      if(sampleShot.audio)await verifyDuration(ffmpeg,sampleFile,'a',sampleShot.duration);
    }catch{throw new Error('PRODUCTION_SAMPLE_MEDIA_INVALID');}}
  }
}

export async function saveProviderClip({url,file,hosts,fetchImpl}){
  const u=new URL(url);
  const name=u.hostname.toLowerCase();
  if(u.protocol!=='https:'||u.username||u.password||u.port||isIP(name)||!name.includes('.')||
     !permittedHost(name,hosts))throw Object.assign(new Error('MEDIA_HOST_NOT_ALLOWED'),{
       host:/^[a-z0-9.-]{1,253}$/.test(name)?name:undefined});
  const response=await fetchImpl(u,{redirect:'error',signal:AbortSignal.timeout(90000)});
  if(!response.ok||!response.body)throw new Error('MEDIA_UNAVAILABLE');
  if(Number(response.headers.get('content-length')||0)>MAX_CLIP_BYTES){
    await response.body.cancel();throw new Error('MEDIA_TOO_LARGE');
  }
  const temp=file+'.'+randomUUID()+'.part';
  let size=0,head=Buffer.alloc(0);
  const limit=new Transform({transform(chunk,_encoding,done){
    size+=chunk.length;
    if(size>MAX_CLIP_BYTES)return done(new Error('MEDIA_TOO_LARGE'));
    if(head.length<32)head=Buffer.concat([head,chunk.subarray(0,32-head.length)]);
    done(null,chunk);
  }});
  try{
    await pipeline(Readable.fromWeb(response.body),limit,createWriteStream(temp,{flags:'wx',mode:0o600}));
    if(size<12||head.toString('ascii',4,8)!=='ftyp')throw new Error('MEDIA_NOT_MP4');
    await rename(temp,file);
    return size;
  }finally{await rm(temp,{force:true});}
}

const crcTable=Array.from({length:256},(_,n)=>{
  for(let bit=0;bit<8;bit++)n=(n>>>1)^((n&1)?0xedb88320:0);
  return n>>>0;
});
async function makeZip(destination,entries){
  const fd=await open(destination,'wx',0o600);
  let offset=0;
  const central=[];
  const append=async data=>{
    if(offset+data.length>MAX_PACK_BYTES)throw new Error('PACK_TOO_LARGE');
    // writeFile on a FileHandle handles short writes and advances its cursor.
    await fd.writeFile(data);offset+=data.length;
  };
  try{
    for(const {name,file,content} of entries){
      const filename=Buffer.from(name),start=offset;
      const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);
      local.writeUInt16LE(0x808,6);local.writeUInt16LE(filename.length,26);await append(local);await append(filename);
      let crc=0xffffffff,size=0;
      for await(const chunk of file?createReadStream(file):[Buffer.from(content)]){
        for(const byte of chunk)crc=(crc>>>8)^crcTable[(crc^byte)&0xff];
        size+=chunk.length;await append(chunk);
      }
      crc=(crc^0xffffffff)>>>0;
      const descriptor=Buffer.alloc(16);descriptor.writeUInt32LE(0x08074b50);descriptor.writeUInt32LE(crc,4);
      descriptor.writeUInt32LE(size,8);descriptor.writeUInt32LE(size,12);await append(descriptor);
      const header=Buffer.alloc(46);header.writeUInt32LE(0x02014b50);header.writeUInt16LE(20,4);header.writeUInt16LE(20,6);
      header.writeUInt16LE(0x808,8);header.writeUInt32LE(crc,16);header.writeUInt32LE(size,20);header.writeUInt32LE(size,24);
      header.writeUInt16LE(filename.length,28);header.writeUInt32LE(start,42);central.push(Buffer.concat([header,filename]));
    }
    const start=offset;
    for(const header of central)await append(header);
    const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);
    end.writeUInt16LE(entries.length,10);end.writeUInt32LE(offset-start,12);end.writeUInt32LE(start,16);await append(end);
  }finally{await fd.close();}
}

export async function deliverEpisode({directory,project,shots,ffmpeg,referenceFiles=[]}){
  const stage=await mkdtemp(path.join(directory,'finish-'));
  const out=path.join(directory,randomUUID()),assets=[];
  try{
    const refs=referenceFiles.map((r,i)=>({id:r.id,name:r.name,file:'references/'+(i+1)+(r.contentType==='image/png'?'.png':'.jpg')}));
    const entries=[{name:'project.json',content:JSON.stringify({title:project.title,source:project.source,productionNotes:project.productionNotes,
      references:refs,shots:shots.map(({shot},i)=>({...shot,file:'shots/'+(i+1)+'.mp4'}))},null,2)}];
    for(const [i,r] of refs.entries())entries.push({name:r.file,file:referenceFiles[i].path});
    const index=[];
    let episodeError=null;
    try{
      if(!ffmpeg)throw new Error('FFMPEG_UNAVAILABLE');
      for(const [i,{shot,file}] of shots.entries()){
        const output=path.join(stage,i+'.mkv');
        const args=['-nostdin','-v','error','-protocol_whitelist','file','-f','mov','-i',file];
        if(!shot.audio)args.push('-f','lavfi','-i','anullsrc=r=48000:cl=stereo');
        args.push('-map','0:v:0','-map',shot.audio?'0:a:0':'1:a:0','-t',String(shot.duration),
          '-vf','scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=24',
          '-c:v','libx264','-pix_fmt','yuv420p','-preset','veryfast','-crf','20','-c:a','pcm_s16le','-ar','48000','-ac','2',output);
        await exec(ffmpeg,args,{timeout:180000,windowsHide:true,maxBuffer:262144});
        await verifyDuration(ffmpeg,output,'v',shot.duration);
        await verifyDuration(ffmpeg,output,'a',shot.duration);
        index.push("file '"+i+".mkv'");
      }
      await writeFile(path.join(stage,'list.txt'),index.join('\n'));
      await exec(ffmpeg,['-nostdin','-v','error','-f','concat','-safe','1','-i','list.txt','-c:v','copy','-c:a','aac','-b:a','160k','-movflags','+faststart',
        'episode.mp4'],{cwd:stage,timeout:180000,windowsHide:true,maxBuffer:262144});
      assets.push({kind:'episode',filename:'短剧成片.mp4',contentType:'video/mp4',local:'episode.mp4'});
    }catch(e){episodeError=e.code==='ENOENT'||e.message==='FFMPEG_UNAVAILABLE'?'FFMPEG_UNAVAILABLE':'EPISODE_RENDER_FAILED';}
    for(const [i,{file}] of shots.entries())entries.push({name:'shots/'+(i+1)+'.mp4',file});
    await makeZip(path.join(stage,'pack.zip'),entries);
    assets.push({kind:'pack',filename:'短剧制作物料.zip',contentType:'application/zip',local:'pack.zip'});
    await mkdir(out,{mode:0o700});
    for(const asset of assets){
      asset.path=path.join(out,asset.local);delete asset.local;
      await rename(path.join(stage,path.basename(asset.path)),asset.path);
      asset.id=randomUUID();asset.size=(await stat(asset.path)).size;
    }
    return {assets,episodeError};
  }catch(error){await rm(out,{force:true,recursive:true});throw error;}
  finally{await rm(stage,{force:true,recursive:true});}
}

