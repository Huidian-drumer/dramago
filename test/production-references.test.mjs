import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,readdirSync} from 'node:fs';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createReferenceStore} from '../experiments/tencent-web-function/production-references.mjs';

const owner='a'.repeat(64),other='b'.repeat(64);
const marker='Private metadata only: synthetic reference / TEST-7741';
function encoder(){
  if(process.env.DRAMAGO_TEST_FFMPEG)return process.env.DRAMAGO_TEST_FFMPEG;
  if(process.env.LOCALAPPDATA){
    const bins=path.join(process.env.LOCALAPPDATA,'DramaGo','media-tools','imageio_ffmpeg','binaries');
    if(existsSync(bins)){
      const file=readdirSync(bins).find(n=>/^ffmpeg-win-[a-z0-9_.-]+\.exe$/i.test(n));
      if(file)return path.join(bins,file);
    }
  }
  try{execFileSync('ffmpeg',['-version'],{windowsHide:true,stdio:'ignore'});return 'ffmpeg';}catch{return null;}
}
const ffmpeg=encoder();
const real={skip:!ffmpeg&&'FFmpeg is needed for real JPEG/PNG decoding'};
function codec(args,input){
  return execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-threads','1',...args],{
    input,windowsHide:true,maxBuffer:12*1024*1024,stdio:['pipe','pipe','pipe']});
}
function frame(type,size='384x320'){
  return codec(['-f','lavfi','-i','color=c=royalblue:s='+size,'-frames:v','1','-threads','1',
    '-c:v',type==='image/png'?'png':'mjpeg','-f','image2pipe','pipe:1']);
}
function pixels(image){
  return codec(['-f','image2pipe','-i','pipe:0','-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'],image);
}
function pngWithComment(bytes){
  const chunk=Buffer.concat([Buffer.from('tEXtComment\0'),Buffer.from(marker)]);
  let crc=0xffffffff;
  for(const byte of chunk){crc^=byte;for(let i=0;i<8;i++)crc=crc&1?(crc>>>1)^0xedb88320:crc>>>1;}
  const size=Buffer.alloc(4),checksum=Buffer.alloc(4);size.writeUInt32BE(chunk.length-4);checksum.writeUInt32BE((~crc)>>>0);
  // PNG signature and the complete IHDR occupy the first 33 bytes.
  return Buffer.concat([bytes.subarray(0,33),size,chunk,checksum,bytes.subarray(33)]);
}
function jpegWithExif(bytes){
  const text=Buffer.from(marker+'\0');
  // Little-endian TIFF with one ASCII ImageDescription tag, inside a valid JPEG APP1 segment.
  const tiff=Buffer.from('49492a000800000001000e010200000000001a00000000000000','hex');
  tiff.writeUInt32LE(text.length,14);
  const app1=Buffer.concat([Buffer.from('Exif\0\0'),tiff,text]);
  const head=Buffer.from([0xff,0xe1,0,0]);head.writeUInt16BE(app1.length+2,2);
  return Buffer.concat([bytes.subarray(0,2),head,app1,bytes.subarray(2)]);
}
function upload(bytes,mime,name='参考图'){return {data:bytes.toString('base64'),mime,name};}
async function setup(t){
  const dir=await mkdtemp(path.join(os.tmpdir(),'dramago-reference-test-'));
  t.after(async()=>{assert.equal(path.dirname(path.resolve(dir)),path.resolve(os.tmpdir()));await rm(dir,{recursive:true,force:true});});
  return {dir,store:createReferenceStore({directory:dir,ffmpeg})};
}

test('real PNG/JPEG references retain decodable pixels and strip PNG text and JPEG EXIF',real,async t=>{
  const {store,dir}=await setup(t);
  for(const [mime,extension,mark] of [['image/png','png',pngWithComment],['image/jpeg','jpg',jpegWithExif]]){
    const bytes=mark(frame(mime));assert.ok(bytes.includes(Buffer.from(marker)));
    const publicMeta=await store.stage(owner,upload(bytes,mime,'../secret/剧照.'+extension));
    assert.equal(publicMeta.name,'剧照.'+extension);
    assert.deepEqual(Object.keys(publicMeta).sort(),['contentType','id','name','size']);
    assert.equal(publicMeta.contentType,mime);
    const file=await store.resolve(owner,publicMeta.id),clean=await readFile(file.path);
    assert.equal(clean.includes(Buffer.from(marker)),false);assert.equal(clean.length,publicMeta.size);
    assert.equal(path.dirname(file.path),path.join(dir,'references',owner));
    const rgb=pixels(clean);assert.equal(rgb.length,384*320*3);
    if(mime==='image/png')assert.deepEqual(rgb,pixels(bytes));
  }
  assert.equal((await readdir(path.join(dir,'references',owner))).some(n=>n.startsWith('.stage-')),false);
});

test('concurrent duplicate uploads share one private handle; each owner controls its own metadata and storage',real,async t=>{
  const {store,dir}=await setup(t),bytes=frame('image/png'),input=upload(bytes,'image/png','角色.png');
  const [one,two]=await Promise.all([store.stage(owner,input),store.stage(owner,input)]);
  assert.deepEqual(one,two);
  const folder=path.join(dir,'references',owner);
  assert.deepEqual((await readdir(folder)).sort(),[one.id+'.json',one.id+'.png'].sort());
  const reopened=createReferenceStore({directory:dir,ffmpeg});
  assert.deepEqual(await reopened.stage(owner,{...input,name:'换个文件名.png'}),one);
  await assert.rejects(reopened.resolve(other,one.id),{code:'REFERENCE_NOT_FOUND',status:404});
  await assert.rejects(reopened.resolve('../'+owner,one.id),{code:'AUTH_REQUIRED'});
  await assert.rejects(reopened.resolve(owner,'../'+one.id),{code:'REFERENCE_NOT_FOUND'});
  const theirs=await reopened.stage(other,{...input,name:'乙.png'});
  assert.equal(theirs.name,'乙.png');
  const own=await reopened.resolve(owner,one.id),external=await reopened.resolve(other,theirs.id);
  assert.notEqual(own.path,external.path);assert.equal(own.name,'角色.png');
});

test('rejects invalid data, misleading type and oversized dimensions; failed decode cleans its scratch directory',real,async t=>{
  const {store,dir}=await setup(t),mime='image/png',good=frame(mime);
  await assert.rejects(store.stage(owner,{data:'%%%!',mime,name:'x'}),{code:'REFERENCE_INVALID'});
  await assert.rejects(store.stage(owner,upload(good,'text/html')),{code:'REFERENCE_INVALID'});
  await assert.rejects(store.stage(owner,upload(good,'image/jpeg')),{code:'REFERENCE_SIZE_INVALID'});
  for(const [width,height] of [[299,300],[9000,800],[5500,5000],[8192,300]]){
    const bytes=Buffer.from(good);bytes.writeUInt32BE(width,16);bytes.writeUInt32BE(height,20);
    await assert.rejects(store.stage(owner,upload(bytes,mime)),{code:'REFERENCE_SIZE_INVALID'});
  }
  const oversized=Buffer.concat([good,Buffer.alloc(4*1024*1024)]);
  await assert.rejects(store.stage(owner,upload(oversized,mime)),{code:'REFERENCE_INVALID'});
  // An intact IHDR but no image data must reach the real decoder and fail closed.
  await assert.rejects(store.stage(owner,upload(good.subarray(0,33),mime)),{code:'REFERENCE_INVALID'});
  assert.deepEqual(await readdir(path.join(dir,'references',owner)),[]);
  const scaled=await store.stage(owner,upload(frame(mime,'2560x800'),mime));
  const png=await readFile((await store.resolve(owner,scaled.id)).path);
  assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[2048,640]);
});
