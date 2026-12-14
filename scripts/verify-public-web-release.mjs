// Read-only external release verification. No cookies, Authorization, model keys,
// OTP requests, authenticated CloudBase calls, browser control or remote changes.
import http from 'node:http';
import https from 'node:https';
import {lookup} from 'node:dns/promises';
import {createHash} from 'node:crypto';
import {readFile,mkdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const root=path.resolve(import.meta.dirname,'..');
const origin='https://dramago.cc';
const expectedManifest='d9c481215c1ddec6fafdff25e0b699b9a95ef32e402158ed72ccfbd101820dd8';
const defaultManifestPath=path.join(root,'scripts/lib/release-baseline.json');
const sdkSha='76818f2747d79f4c2b694c201507bb3a9a90ac170592ce94545791dff98756e4';
const digest=value=>createHash('sha256').update(value).digest('hex');

function manifestOptions({manifestPath,manifestSha}={}){
  if((manifestPath!==undefined)!==(manifestSha!==undefined))throw new Error('MANIFEST_ARGUMENTS_REQUIRED_TOGETHER');
  if(manifestPath===undefined)return{manifestPath:defaultManifestPath,manifestSha:expectedManifest};
  if(typeof manifestPath!=='string'||!manifestPath.trim()||manifestPath.includes('\0'))throw new Error('INVALID_MANIFEST_PATH');
  if(typeof manifestSha!=='string'||!/^[a-f0-9]{64}$/iu.test(manifestSha))throw new Error('INVALID_MANIFEST_SHA');
  return{manifestPath,manifestSha:manifestSha.toLowerCase()};
}

export function parseReleaseArguments(args){
  if(args.length===1&&args[0]==='--help')return{help:true};
  const options={httpsOnly:false},seen=new Set();
  for(const arg of args){
    const key=arg==='--https-only'?'httpsOnly':arg.startsWith('--manifest=')?'manifestPath':arg.startsWith('--manifest-sha=')?'manifestSha':arg.startsWith('--out=')?'output':null;
    if(!key||seen.has(key))throw new Error('INVALID_ARGUMENTS');seen.add(key);
    options[key]=key==='httpsOnly'?true:arg.slice(arg.indexOf('=')+1);
    if(key==='output'&&!options[key].trim())throw new Error('INVALID_ARGUMENTS');
  }
  return{...options,...manifestOptions(options)};
}

export async function loadReleaseManifest(options={}){
  const {manifestPath,manifestSha}=manifestOptions(options),bytes=await readFile(manifestPath);
  // Bind the exact reviewed bytes before parsing; reformatting changes identity.
  if(digest(bytes)!==manifestSha)throw new Error('EXPECTED_RELEASE_MANIFEST_CHANGED');
  let manifest;try{manifest=JSON.parse(bytes);}catch{throw new Error('RELEASE_MANIFEST_INVALID');}
  const files=manifest?.files;
  if(manifest?.schema!=='dramago-web-function-package-v1'||!files||typeof files!=='object'||Array.isArray(files)||!Object.hasOwn(files,'public/index.html'))throw new Error('RELEASE_MANIFEST_INVALID');
  for(const [name,file]of Object.entries(files)){
    if(!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/u.test(name)||name.split('/').some(part=>part==='.'||part==='..')||!file||!Number.isSafeInteger(file.bytes)||file.bytes<0||typeof file.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(file.sha256))throw new Error('RELEASE_MANIFEST_INVALID');
  }
  return manifest;
}

function request(url,{post=false,maxBytes=2_000_000}={}){
  return new Promise((resolve,reject)=>{
    let done=false;const target=new URL(url);
    const finish=(error,value)=>{if(done)return;done=true;clearTimeout(deadline);if(error)reject(error);else resolve(value);};
    const outbound=(target.protocol==='https:'?https:http).request(target,{method:post?'POST':'GET',agent:false,rejectUnauthorized:true,
      headers:{'cache-control':'no-cache','user-agent':'DramaGo-Unauthenticated-Release-Check/1',...(post?{'content-type':'application/json',origin,'sec-fetch-site':'same-origin'}:{})}},response=>{
      const certificate=target.protocol==='https:'?response.socket?.getPeerCertificate():null;
      const tls=certificate?{authorized:response.socket.authorized===true,servername:target.hostname,valid_to:certificate.valid_to,fingerprint256:certificate.fingerprint256}:null;
      const chunks=[];let count=0;
      response.on('data',chunk=>{count+=chunk.length;if(count>maxBytes){finish(new Error('RESPONSE_TOO_LARGE'));response.destroy();outbound.destroy();}else chunks.push(chunk);});
      response.on('error',()=>finish(new Error('RESPONSE_INTERRUPTED')));
      response.on('aborted',()=>finish(new Error('RESPONSE_INTERRUPTED')));
      response.on('end',()=>{
        finish(null,{status:response.statusCode,headers:response.headers,body:Buffer.concat(chunks),tls});
      });
    });
    const deadline=setTimeout(()=>{finish(new Error('REQUEST_TIMEOUT'));outbound.destroy();},12_000);
    outbound.on('error',error=>finish(new Error(/^[A-Z][A-Z0-9_]{1,70}$/u.test(error.code||'')?error.code:'REQUEST_FAILED')));
    outbound.end(post?'{}':undefined);
  });
}

// The second argument is an offline test seam; the CLI always uses native I/O.
// The origin is fixed and cannot be supplied by either arguments or a manifest.
export async function verifyPublicRelease(options={}, {request:send=request,lookup:resolveDns=lookup}={}){
  const {httpsOnly=false}=options,{manifestSha}=manifestOptions(options);
  const manifest=await loadReleaseManifest(options),checks=[];
  const report={schema:'dramago-external-release-verification-v1',started_at:new Date().toISOString(),origin,
    manifest_sha256:manifestSha,https_only:httpsOnly,authenticated_requests_sent:0,otp_requests_sent:0,model_keys_sent:0,dns:{},checks};
  const check=async(name,operation)=>{
    try{const detail=await operation();checks.push({name,pass:true,...detail});}
    catch(error){checks.push({name,pass:false,error:/^[A-Z][A-Z0-9_]{1,80}$/u.test(error.message||'')?error.message:'CHECK_FAILED'});}
  };
  const expect=(value,code)=>{if(!value)throw new Error(code);};
  for(const host of ['dramago.cc','www.dramago.cc'])await check('dns:'+host,async()=>{
    const addresses=await resolveDns(host,{all:true,verbatim:true});expect(addresses.length>0,'DNS_EMPTY');report.dns[host]=addresses;return{addresses};
  });
  await check('https:index-and-security-headers',async()=>{
    const response=await send(origin+'/');expect(response.status===200,'INDEX_STATUS');expect(response.tls?.authorized,'TLS_NOT_AUTHORIZED');
    expect(response.body.length===manifest.files['public/index.html'].bytes&&digest(response.body)===manifest.files['public/index.html'].sha256,'INDEX_RELEASE_HASH_MISMATCH');
    const headers=response.headers,policy=String(headers['content-security-policy']||''),script=policy.split(';').find(rule=>rule.trim().startsWith('script-src '))||'';
    expect(headers['cache-control']==='no-store','INDEX_CACHE_POLICY');expect(headers['x-content-type-options']==='nosniff','NOSNIFF_MISSING');
    expect(headers['x-frame-options']==='DENY','FRAME_POLICY_MISSING');expect(headers['referrer-policy']==='no-referrer','REFERRER_POLICY_MISSING');
    expect(/max-age=[1-9]\d*/u.test(headers['strict-transport-security']||''),'HSTS_MISSING');
    expect(policy.includes("default-src 'none'")&&policy.includes("frame-ancestors 'none'"),'CSP_BASELINE_MISSING');
    expect(script.includes("'self'")&&script.includes("'wasm-unsafe-eval'")&&script.includes("'sha256-")&&!script.includes("'unsafe-eval'")&&!script.includes("'unsafe-inline'"),'CSP_SCRIPT_POLICY_MISMATCH');
    expect(response.body.toString().includes('辽ICP备2026026971号-1'),'ICP_NUMBER_MISSING');return{status:response.status,sha256:digest(response.body),tls:response.tls};
  });
  await check('https:www-redirect',async()=>{
    const response=await send('https://www.dramago.cc/');expect([301,308].includes(response.status),'WWW_REDIRECT_STATUS');
    expect(response.headers.location===origin+'/','WWW_REDIRECT_TARGET');expect(response.tls?.authorized,'WWW_TLS_NOT_AUTHORIZED');return{status:response.status,location:response.headers.location,tls:response.tls};
  });
  // Compare every public asset, including JS modules and the pinned local SDK,
  // against the reviewed package. Native HTTP requests never follow redirects.
  const assets=Object.entries(manifest.files).filter(([name])=>name.startsWith('public/')&&name!=='public/index.html');
  for(let offset=0;offset<assets.length;offset+=3)await Promise.all(assets.slice(offset,offset+3).map(([name,expected])=>check('asset:'+name.slice(7),async()=>{
    const response=await send(origin+'/'+name.slice(7));expect(response.status===200,'ASSET_STATUS');expect(response.headers['cache-control']==='no-store','ASSET_CACHE_POLICY');
    expect(response.body.length===expected.bytes&&digest(response.body)===expected.sha256,'ASSET_RELEASE_HASH_MISMATCH');
    if(name==='public/cloudbase.full.2.28.6.js')expect(digest(response.body)===sdkSha,'SDK_PIN_MISMATCH');return{status:response.status,bytes:response.body.length,sha256:digest(response.body)};
  })));
  const privatePaths=[...new Set(['/.env','/.env.example','/server.mjs','/handler.mjs','/safe-custom-transport.mjs','/backend/gate-d-auth-bridge-core.js','/package.json',
    '/feedback-service.mjs','/feedback-mailer.mjs','/backend/vendor/nodemailer-10.5.0/dist/esm/nodemailer.js','/backend/vendor/nodemailer-10.5.0/LICENSE','/operations/configure-feedback-mail.py',
    ...Object.keys(manifest.files).filter(name=>!name.startsWith('public/')).map(name=>'/'+name)])];
  for(let offset=0;offset<privatePaths.length;offset+=3)await Promise.all(privatePaths.slice(offset,offset+3).map(route=>check('private-path:'+route,async()=>{
    const response=await send(origin+route);expect(response.status===404,'PRIVATE_FILE_EXPOSED');return{status:response.status};
  })));
  for(const route of ['/api/session','/api/authorize','/api/provider','/api/feedback'])await check('anonymous:'+route,async()=>{
    const response=await send(origin+route,{post:true});expect(response.status===401,'ANONYMOUS_ROUTE_NOT_CLOSED');
    let body;try{body=JSON.parse(response.body);}catch{throw new Error('ANONYMOUS_RESPONSE_INVALID');}
    expect(body.error==='AUTH_REQUIRED','ANONYMOUS_ERROR_MISMATCH');return{status:response.status,error_code:body.error};
  });
  if(!httpsOnly)for(const host of ['dramago.cc','www.dramago.cc'])await check('http-redirect:'+host,async()=>{
    const route='/__dramago_release_check__?source=launch',response=await send('http://'+host+route);
    expect([301,308].includes(response.status),'HTTP_REDIRECT_STATUS');expect(response.headers.location===origin+route,'HTTP_REDIRECT_TARGET');
    return{status:response.status,location:response.headers.location};
  });
  report.completed_at=new Date().toISOString();report.pass=checks.every(item=>item.pass);return report;
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const options=parseReleaseArguments(process.argv.slice(2));
  if(options.help)console.log('node scripts/verify-public-web-release.mjs [--https-only] [--out=report.json] [--manifest=release.manifest.json --manifest-sha=64hex]\nBoth manifest flags are required together; omitted flags use the pinned baseline file hashes. Origin is fixed to https://dramago.cc.\nUnauthenticated read-only HTTP/TLS/assets check; no redirects followed and no OTP/model credentials sent.');
  else{
    const result=await verifyPublicRelease(options),output=options.output;
    if(output){const target=path.resolve(output);await mkdir(path.dirname(target),{recursive:true});await writeFile(target,JSON.stringify(result,null,2)+'\n');}
    console.log(JSON.stringify(result,null,2));if(!result.pass)process.exitCode=1;
  }
}
