import {cp,mkdir,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
const experiment=path.resolve(import.meta.dirname,'..'),root=path.resolve(experiment,'../..'),dist=path.join(experiment,'dist');
const requiredApiRoutes=['authorize','execute','fingerprint','inspect','logout','provider','session'];
async function assertApiRoutes(directory,label){
  for(const route of requiredApiRoutes){
    const source=await readFile(path.join(directory,`${route}.js`),'utf8').catch(()=>null);
    if(!source||!source.includes('export function onRequestPost'))throw new Error(`${label.toUpperCase()}_API_ROUTE_MISSING:${route}`);
    if(source.includes('onRequestGet'))throw new Error(`${label.toUpperCase()}_API_ROUTE_METHOD_UNSAFE:${route}`);
  }
}
await assertApiRoutes(path.join(experiment,'cloud-functions/api'),'source');
execFileSync(process.execPath,[path.join(root,'scripts/build-browser-local.mjs')],{cwd:root,stdio:'inherit'});
await rm(dist,{recursive:true,force:true});await mkdir(dist,{recursive:true});
await cp(path.join(root,'dist/browser-local'),dist,{recursive:true});
await cp(path.join(root,'browser-local/tencent-cloudbase-adapter.js'),path.join(dist,'tencent-cloudbase-adapter.js'));
const sdk=await readFile(path.join(root,'vendor/cloudbase.full.2.28.6.js'));
if(createHash('sha256').update(sdk).digest('hex')!=='76818f2747d79f4c2b694c201507bb3a9a90ac170592ce94545791dff98756e4')throw new Error('CLOUDBASE_SDK_INTEGRITY_MISMATCH');
await writeFile(path.join(dist,'cloudbase.full.2.28.6.js'),sdk);
await cp(path.join(experiment,'cloud-functions'),path.join(dist,'cloud-functions'),{recursive:true});
await cp(path.join(experiment,'server'),path.join(dist,'server'),{recursive:true});
await assertApiRoutes(path.join(dist,'cloud-functions/api'),'dist');
const edgeOneConfig=JSON.parse(await readFile(path.join(experiment,'edgeone.json'),'utf8'));
// `dist` is uploaded as the project root. Point the remote builder at that root,
// not at a non-existent nested `dist/dist` directory.
edgeOneConfig.outputDirectory='.';
await writeFile(path.join(dist,'edgeone.json'),`${JSON.stringify(edgeOneConfig,null,2)}\n`);
async function filesUnder(directory){
  const entries=await readdir(directory,{withFileTypes:true});
  const nested=await Promise.all(entries.map(entry=>entry.isDirectory()?filesUnder(path.join(directory,entry.name)):[path.join(directory,entry.name)]));
  return nested.flat();
}
for(const file of await filesUnder(dist))if(file.endsWith('.mjs'))await rename(file,`${file.slice(0,-4)}.js`);
for(const file of await filesUnder(dist))if(/\.(?:html|js)$/u.test(file)){
  const value=await readFile(file,'utf8');
  if(value.includes('.mjs'))await writeFile(file,value.replaceAll('.mjs','.js'));
}
// The provider channel lives three levels below the repository root in source,
// but the Preview artifact flattens it to dist/server. Rewrite only its known
// repository-relative imports so EdgeOne resolves the audited copied modules.
const providerChannelPath=path.join(dist,'server','gate-d-provider-channel-core.js');
const providerChannelSource=await readFile(providerChannelPath,'utf8');
await writeFile(providerChannelPath,providerChannelSource
  .replaceAll("../../../worker/","../worker/"));
let html=await readFile(path.join(dist,'index.html'),'utf8');
const scripts=`<script>window.__DRAMAGO_TENCENT_CONFIG__=Object.freeze({envId:'dramago-v14-preview-d5bhad4950a4',region:'ap-shanghai',functionName:'gate-d-preview-control',providerPreview:true});</script>\n<script src="/cloudbase.full.2.28.6.js"></script>\n<script src="/tencent-cloudbase-adapter.js"></script>`;
html=html.replace(/<script\s+src="\/browser-local\/entry\.js"\s+type="module"><\/script>/u,`${scripts}\n<script src="/browser-local/entry.js" type="module"></script>`);
await writeFile(path.join(dist,'index.html'),html);
console.log('Tencent Gate D preview assets prepared; no credentials, works or provider keys included.');
