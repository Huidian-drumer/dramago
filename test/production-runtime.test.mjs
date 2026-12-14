import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {quoteProduction} from '../browser-local/production-pricing.mjs';
import {createProductionRuntime} from '../experiments/tencent-web-function/production-runtime.mjs';
import {fixture} from './helpers/tencent-web-fixture.mjs';

const owner='0'.repeat(64),origin='https://dramago.cc';
const req=(action,body={})=>new Request(origin+'/api/production/'+action,{method:'POST',
  headers:{'content-type':'application/json'},body:JSON.stringify(body)});

test('quotes use documented per-model rates and durations; unverified configurations never look free',()=>{
  const estimate=(model,seconds,resolution='720p',audio=true)=>quoteProduction({model,resolution,audio,durations:seconds});
  assert.equal(estimate('kling-video-v3_0_omni',[12]).credits,108);
  assert.equal(estimate('kling-video-v3_0',[3,8,9]).credits,180);
  assert.equal(estimate('kling-video-v2_6',[5,10],'1080p').credits,150);
  assert.equal(estimate('kling-video-v2_6',[5,10],'720p',false).credits,45);
  assert.equal(estimate('kling-video-o1',[5],'1080p',false).credits,40);
  assert.equal(estimate('kling-video-v2_5',[5,5],'1080p',false).credits,50);
  assert.equal(estimate('kling-video-v2_5',[10],'1080p',false).credits,50);
  assert.equal(estimate('kling-video-v2_5',[5,10],'720p',false).credits,45);
  assert.equal(estimate('kling-video-v2_5',[5],'1080p',true).credits,null);
  assert.equal(estimate('kling-video-v3_0',[5],'1080p',false).credits,40);
  assert.equal(estimate('kling-video-v4_0',[5,10]).credits,150);
  assert.equal(estimate('kling-video-v4_0',[5],'1080p').credits,75);
  assert.equal(estimate('kling-video-v4_0_flash',[5,10]).credits,90);
  assert.equal(estimate('kling-video-v4_0',[30]).credits,300);
  assert.equal(estimate('kling-video-v4_0_flash',[20]).credits,120);
  assert.equal(estimate('kling-video-v4_0_flash',[21]).credits,null);
  assert.equal(estimate('kling-video-v3_0_turbo',[5,10]).credits,120);
  assert.equal(estimate('kling-video-v3_0_turbo',[5],'1080p').credits,50);
  for(const x of [estimate('unknown',[5]),estimate('kling-video-v4_0',[8],'720p',false),estimate('kling-video-v4_0_flash',[10],'1080p'),
    estimate('kling-video-v2_6',[7],'1080p'),estimate('kling-video-v3_0',[0]),estimate('kling-video-v3_0',[5],'720p','false')]){
    assert.equal(x.known,false); assert.equal(x.credits,null);
  }
});

test('account response preserves a real zero, never borrows an identity from the request body, no debit for quotes',async()=>{
  const events=[],runtime=createProductionRuntime({authenticate:async()=>owner,provider:{
    account:async id=>{events.push(['account',id]);return {connected:true,balance:0,checkedAt:'2026-12-02T00:00:00Z',mode:'local_preview'};},
    capabilities:async id=>{events.push(['models',id]);return {models:[{model:'model-one',arguments:[]}]};}},
    jobService:{execute:async(id,action)=>{events.push([action,id]);return {quote:{credits:9}};}}});
  const balance=await (await runtime.handle(req('account',{owner:'f'.repeat(64)}))).json();
  assert.equal(balance.balance,0);assert.equal(balance.generationEnabled,false);assert.deepEqual(balance.models,['model-one']);
  assert.equal((await runtime.handle(req('quote'))).status,200);
  assert.equal((await runtime.handle(req('sample',{approved:true}))).status,403);
  assert.deepEqual(events,[['account',owner],['models',owner],['quote',owner]]);
});

test('the Tencent entry point requires a signed-in DramaGo session before returning production account information',async()=>{
  const f=fixture();
  assert.equal((await f.call('/api/production/account',{authenticated:false})).status,401);
  const {csrf_token}=await (await f.call('/api/session')).json();
  assert.equal((await f.call('/api/production/account')).status,403);
  const response=await f.call('/api/production/account',{csrf:csrf_token});
  assert.equal(response.status,200);
  const account=await response.json();
  assert.equal(account.connected,false);
  assert.equal(account.balance,null);
  assert.equal(account.generationEnabled,false);
  assert.equal(f.providerCalls,0);
});

test('the callback is same-origin only, scrubs its address and does not embed the incoming authorization code',async()=>{
  const runtime=createProductionRuntime({authenticate:async()=>null});
  assert.equal((await runtime.handle(req('account'))).status,401);
  const cb=await runtime.handle(new Request(origin+'/api/production/kling/callback?code=private-test-value&state=test'));
  assert.equal(cb.headers.get('referrer-policy'),'no-referrer');
  assert.equal(cb.headers.get('cache-control'),'no-store');
  const html=await cb.text();
  assert.ok(html.includes('replaceState')&&html.includes('location.origin'));
  assert.ok(!html.includes('private-test-value'));
});

test('a supported long Chinese script fits together with its shots in a project request',async()=>{
  const source='戏'.repeat(100000);
  const shots=Array.from({length:20},()=>({prompt:source.slice(0,5000)}));
  const r=createProductionRuntime({authenticate:async()=>owner,jobService:{async execute(_owner,action,body){
    assert.equal(action,'create');assert.equal(body.source.text.length,100000);return {ok:true};
  }}});
  assert.equal((await r.handle(req('create',{source:{text:source},shots}))).status,200);
  assert.equal((await r.handle(req('sample',{padding:source+source}))).status,413);
});

test('media is streamed only after owner and asset resolution',async()=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'dg-media-route-'));const file=path.join(dir,'source.mp4');
  try{
    await writeFile(file,'media');
    const instance=createProductionRuntime({authenticate:async()=>owner,jobService:{
      async download(id,project,asset){assert.equal(id,owner);assert.equal(project,'p');assert.equal(asset,'a');
        return {path:file,size:4,contentType:'video/mp4',filename:'成片.mp4'};}
    }});
    const response=await instance.handle(req('download',{projectId:'p',assetId:'a'}));
    assert.equal(response.headers.get('content-length'),'4');
    assert.match(response.headers.get('content-disposition'),/filename\*=UTF-8/);
    assert.equal(await response.text(),'media');
  }finally{await rm(dir,{recursive:true,force:true});}
});
