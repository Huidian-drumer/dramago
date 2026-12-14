import test,{mock} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import {syncBuiltinESMExports} from 'node:module';

let nativeNetworkAttempts=0;
const forbidNetwork=()=>{nativeNetworkAttempts++;throw new Error('UNEXPECTED_NATIVE_NETWORK_ATTEMPT');};
mock.method(http,'request',forbidNetwork);mock.method(https,'request',forbidNetwork);mock.method(dns,'lookup',forbidNetwork);syncBuiltinESMExports();
const verifier=await import('../scripts/verify-public-web-release.mjs');
test.after(()=>{assert.equal(nativeNetworkAttempts,0,'all verification must use the explicit offline transport');mock.restoreAll();syncBuiltinESMExports();});

const sha=value=>createHash('sha256').update(value).digest('hex');
const origin='https://dramago.cc';
const bodies={'public/index.html':Buffer.from('<!doctype html>辽ICP备2026026971号-1'),'public/one.js':Buffer.from('export const value=1;'),'public/two.css':Buffer.from('body{color:green}')};
const privateNames=['feedback-service.mjs','feedback-mailer.mjs','backend/vendor/nodemailer-10.5.0/dist/esm/nodemailer.js','operations/configure-feedback-mail.py'];
async function fixture(t,mutate=()=>{}){
  const prefix=path.join(os.tmpdir(),'dramago-release-verifier-');
  const dir=await mkdtemp(prefix);t.after(async()=>{assert.ok(path.resolve(dir).startsWith(prefix));await rm(dir,{recursive:true,force:true});});
  const manifest={schema:'dramago-web-function-package-v1',files:Object.fromEntries([...Object.entries(bodies),...privateNames.map(name=>[name,Buffer.from('private synthetic file')])].map(([name,value])=>[name,{bytes:value.length,sha256:sha(value)}]))};
  mutate(manifest);const bytes=Buffer.from(JSON.stringify(manifest,null,2)+'\r\n'),manifestPath=path.join(dir,'new release.manifest.json');await writeFile(manifestPath,bytes);
  return{manifestPath,manifestSha:sha(bytes),bytes,manifest};
}
function offlineTransport({badAsset=false,exposePrivate=false,feedbackOpen=false}={}){
  const calls=[],dns=[];
  return{calls,dns,request:async(url,{post=false}={})=>{
    calls.push({url,post});const target=new URL(url);
    const headers={'cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY','referrer-policy':'no-referrer','strict-transport-security':'max-age=31536000',
      'content-security-policy':"default-src 'none'; frame-ancestors 'none'; script-src 'self' 'wasm-unsafe-eval' 'sha256-synthetic'"};
    if(target.protocol==='http:'||target.hostname==='www.dramago.cc')return{status:308,headers:{location:origin+target.pathname+target.search},body:Buffer.alloc(0),tls:{authorized:true}};
    if(target.pathname.startsWith('/api/'))return{status:target.pathname==='/api/feedback'&&feedbackOpen?200:401,headers,body:Buffer.from('{"error":"AUTH_REQUIRED"}'),tls:{authorized:true}};
    const name=target.pathname==='/'?'public/index.html':'public'+target.pathname;
    if(bodies[name])return{status:200,headers,body:badAsset&&name==='public/one.js'?Buffer.from('modified'):bodies[name],tls:{authorized:true}};
    return{status:exposePrivate&&target.pathname==='/feedback-mailer.mjs'?200:404,headers,body:Buffer.alloc(0),tls:{authorized:true}};
  },lookup:async host=>{dns.push(host);return[{address:'203.0.113.10',family:4}];}};
}

test('CLI requires paired manifest path and exact digest and cannot override the production origin',()=>{
  const defaults=verifier.parseReleaseArguments([]);assert.match(defaults.manifestPath,/release-baseline\.json$/u);assert.equal(defaults.manifestSha,'d9c481215c1ddec6fafdff25e0b699b9a95ef32e402158ed72ccfbd101820dd8');
  const options=verifier.parseReleaseArguments(['--https-only','--manifest=relative/new release.json','--manifest-sha='+'A'.repeat(64),'--out=reports/result.json']);
  assert.equal(options.manifestPath,'relative/new release.json');assert.equal(options.manifestSha,'a'.repeat(64));assert.equal(options.httpsOnly,true);assert.equal(options.output,'reports/result.json');
  for(const args of [['--manifest=new.json'],['--manifest-sha='+'a'.repeat(64)],['--manifest='],['--manifest=a','--manifest-sha=nope'],['--origin=https://attacker.invalid'],['--out=a','--out=b'],['--https-only','--https-only'],['--manifest=a','--manifest=b','--manifest-sha='+'a'.repeat(64)]])assert.throws(()=>verifier.parseReleaseArguments(args),args.join(' '));
});

test('manifest digest binds exact file bytes before JSON parsing and rejects malformed or unsafe public paths',async t=>{
  const valid=await fixture(t);assert.deepEqual(await verifier.loadReleaseManifest(valid),valid.manifest);
  await writeFile(valid.manifestPath,Buffer.concat([valid.bytes,Buffer.from(' ')]));await assert.rejects(verifier.loadReleaseManifest(valid),/EXPECTED_RELEASE_MANIFEST_CHANGED/u);
  await assert.rejects(verifier.loadReleaseManifest({manifestPath:valid.manifestPath}),/MANIFEST_ARGUMENTS_REQUIRED_TOGETHER/u);
  await writeFile(valid.manifestPath,'not JSON');await assert.rejects(verifier.loadReleaseManifest({...valid,manifestSha:'0'.repeat(64)}),/EXPECTED_RELEASE_MANIFEST_CHANGED/u);
  await assert.rejects(verifier.loadReleaseManifest({...valid,manifestSha:sha('not JSON')}),/RELEASE_MANIFEST_INVALID/u);
  for(const name of ['public/../api/feedback','public//attacker.invalid/a','public/a?secret=1','public/a%2f..%2fa','public/a\\b']){
    const unsafe=await fixture(t,manifest=>{manifest.files[name]={bytes:1,sha256:'a'.repeat(64)};});await assert.rejects(verifier.loadReleaseManifest(unsafe),/RELEASE_MANIFEST_INVALID/u);
  }
  const malformed=await fixture(t,manifest=>{manifest.files['public/one.js'].bytes=-1;});await assert.rejects(verifier.loadReleaseManifest(malformed),/RELEASE_MANIFEST_INVALID/u);
});

test('omitted manifest flags still load the pinned baseline checksums without networking',async()=>{
  const manifest=await verifier.loadReleaseManifest();assert.equal(manifest.schema,'dramago-web-function-package-v1');assert.ok(manifest.files['public/index.html']);assert.ok(manifest.files['public/cloudbase.full.2.28.6.js']);
});

test('offline verifier compares every public file and closes feedback and every packaged private path',async t=>{
  assert.equal(typeof verifier.loadReleaseManifest,'function');
  const input=await fixture(t),transport=offlineTransport();const result=await verifier.verifyPublicRelease({...input,origin:'https://attacker.invalid'},transport);
  assert.equal(result.pass,true);assert.equal(result.origin,origin);assert.equal(result.manifest_sha256,input.manifestSha);assert.deepEqual(transport.dns,['dramago.cc','www.dramago.cc']);
  for(const name of Object.keys(bodies))assert.ok(transport.calls.some(call=>call.url===origin+(name==='public/index.html'?'/':'/'+name.slice(7))));
  for(const name of privateNames)assert.ok(result.checks.some(check=>check.name==='private-path:/'+name&&check.status===404));
  assert.ok(result.checks.some(check=>check.name==='anonymous:/api/feedback'&&check.status===401));
  assert.ok(transport.calls.every(call=>['dramago.cc','www.dramago.cc'].includes(new URL(call.url).hostname)));
  assert.equal(result.authenticated_requests_sent,0);assert.equal(result.otp_requests_sent,0);assert.equal(result.model_keys_sent,0);
});

test('integrity, private file exposure and anonymous feedback failures fail closed without real networking',async t=>{
  assert.equal(typeof verifier.loadReleaseManifest,'function');
  const input=await fixture(t);
  for(const flags of [{badAsset:true},{exposePrivate:true},{feedbackOpen:true}]){
    const result=await verifier.verifyPublicRelease({...input,httpsOnly:true},offlineTransport(flags));assert.equal(result.pass,false,JSON.stringify(flags));assert.ok(result.checks.some(check=>!check.pass));
  }
  const badIndexSize=await fixture(t,manifest=>{manifest.files['public/index.html'].bytes++;});const result=await verifier.verifyPublicRelease({...badIndexSize,httpsOnly:true},offlineTransport());
  assert.equal(result.pass,false);assert.ok(result.checks.some(check=>check.error==='INDEX_RELEASE_HASH_MISMATCH'),'index size must match even when its SHA matches');
  const transport=offlineTransport();await assert.rejects(verifier.verifyPublicRelease({...input,manifestSha:'0'.repeat(64)},transport),/EXPECTED_RELEASE_MANIFEST_CHANGED/u);assert.equal(transport.calls.length,0);assert.equal(transport.dns.length,0);
});
