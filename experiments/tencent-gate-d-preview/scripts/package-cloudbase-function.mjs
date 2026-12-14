import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {cp,mkdir,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const experiment=path.resolve(import.meta.dirname,'..');
const source=path.join(experiment,'cloudbase-functions','gate-d-preview-control');
const requested=process.argv[2]?path.resolve(process.argv[2]):path.join(experiment,'.cloudbase-package','gate-d-preview-control');
const expected=['core.js','index.js','package.json'];

function fail(message){throw new Error(message);}
async function sha256(file){return createHash('sha256').update(await readFile(file)).digest('hex').toUpperCase();}
async function filesUnder(directory,prefix=''){
  const entries=await readdir(directory,{withFileTypes:true});
  const result=[];
  for(const entry of entries){
    const relative=path.posix.join(prefix,entry.name),absolute=path.join(directory,entry.name);
    if(entry.isDirectory())result.push(...await filesUnder(absolute,relative));
    else result.push(relative);
  }
  return result.sort();
}

if(requested===source||source.startsWith(`${requested}${path.sep}`))fail('PACKAGE_OUTPUT_MUST_NOT_OVERWRITE_SOURCE');
await rm(requested,{recursive:true,force:true});
await mkdir(path.dirname(requested),{recursive:true});
await cp(source,requested,{recursive:true,errorOnExist:true,force:false});

const files=await filesUnder(requested);
if(JSON.stringify(files)!==JSON.stringify(expected))fail(`PACKAGE_FILE_SET_INVALID:${files.join(',')}`);
for(const file of expected){
  const sourceFile=path.join(source,file),packageFile=path.join(requested,file);
  if((await stat(sourceFile)).size!==(await stat(packageFile)).size||await sha256(sourceFile)!==await sha256(packageFile))fail(`PACKAGE_SOURCE_MISMATCH:${file}`);
}

const core=await readFile(path.join(requested,'core.js'),'utf8');
const index=await readFile(path.join(requested,'index.js'),'utf8');
if((core.match(/const crypto=require\('node:crypto'\);/gu)||[]).length!==1)fail('CORE_CRYPTO_DECLARATION_COUNT_INVALID');
if((core.match(/module\.exports=/gu)||[]).length!==1)fail('CORE_EXPORT_COUNT_INVALID');
if((index.match(/exports\.main=/gu)||[]).length!==1)fail('INDEX_MAIN_COUNT_INVALID');

for(const file of ['core.js','index.js'])execFileSync(process.execPath,['--check',path.join(requested,file)],{stdio:'pipe'});
const loadProbe=`
const Module=require('node:module'),path=require('node:path');
const original=Module._load;
Module._load=function(request,parent,isMain){
  if(request==='@cloudbase/node-sdk')return{SYMBOL_CURRENT_ENV:'synthetic',init(){return{database(){return{}},auth(){return{getUserInfo(){return null}}}}}};
  return original.call(this,request,parent,isMain);
};
const loaded=require(path.join(process.argv[1],'index.js'));
if(typeof loaded.main!=='function')throw new Error('CLOUDBASE_MAIN_NOT_LOADABLE');
`;
execFileSync(process.execPath,['-e',loadProbe,requested],{stdio:'pipe'});

const manifest={
  schema:'dramago-cloudbase-package-v1',
  function:'gate-d-preview-control',
  runtime:'Nodejs20.19',
  generated_at:new Date().toISOString(),
  host:{platform:process.platform,node:process.version,hostname_hash:createHash('sha256').update(os.hostname()).digest('hex').slice(0,12)},
  files:Object.fromEntries(await Promise.all(expected.map(async file=>[file,{bytes:(await stat(path.join(requested,file))).size,sha256:await sha256(path.join(requested,file))}])))
};
const manifestPath=path.join(path.dirname(requested),'gate-d-preview-control.manifest.json');
await writeFile(manifestPath,`${JSON.stringify(manifest,null,2)}\n`);
console.log(JSON.stringify({ok:true,package_dir:requested,manifest:manifestPath,files:manifest.files},null,2));
