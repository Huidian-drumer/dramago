import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createKlingAccountAdapter} from '../experiments/tencent-web-function/kling-account.mjs';
import {registerKlingClient} from '../experiments/tencent-web-function/kling-account-oauth.mjs';

const a='a'.repeat(64),b='b'.repeat(64);
const json=value=>Response.json(value);
async function setup(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'dramago-kling-account-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const env={DRAMAGO_KLING_MODE:'web_oauth',DRAMAGO_PUBLIC_ORIGIN:'https://dramago.cc',DRAMAGO_KLING_DATA_DIR:root,
    DRAMAGO_KLING_SEAL_KEY:randomBytes(32).toString('base64'),DRAMAGO_KLING_CLIENT_ID:'dedicated-test'};
  const calls=[];let challenge,clock=0,refreshCount=0;
  const uploads=[],uploadPolicy={target:'https://klingai.com/fixture-upload',media:'https://klingai.com/fixture-media'};
  const omni={model:'kling-video-v3_0_omni',arguments:[{name:'duration',allowedValues:['5']}],
    inputs:['image_1','image_2','image_3','image_4'].map(name=>({name,required:false}))};
  const fetchImpl=async(url,options)=>{
    if(url==='https://klingai.com/fixture-upload'){
      assert.equal(options.redirect,'error');assert.equal(options.headers,undefined);assert.equal(options.body.get('ticket'),'test-ticket');
      const file=options.body.get('file');uploads.push({name:file.name,size:file.size,type:file.type});
      return json({data:{file_url:uploadPolicy.media}});
    }
    assert.match(url,/^https:\/\/klingai\.com\/(auth|mcp)/);
    if(url.endsWith('/revoke'))return new Response(null,{status:200});
    if(url.endsWith('/token')){
      const form=options.body;assert.equal(form.get('client_id'),'dedicated-test');
      if(form.get('grant_type')==='authorization_code'){
        assert.equal(form.get('redirect_uri'),'https://dramago.cc/api/production/kling/callback');
        assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'),challenge);
      }else {assert.equal(form.get('refresh_token'),'TEST_REFRESH');refreshCount++;}
      return json({access_token:'TEST_ACCESS',refresh_token:'TEST_REFRESH',expires_in:120});
    }
    assert.equal(options.headers.Authorization,'Bearer TEST_ACCESS');
    const body=JSON.parse(options.body);
    if(body.method==='initialize')return json({id:1,result:{protocolVersion:'2025-03-26'}});
    if(body.method==='notifications/initialized')return new Response(null,{status:202});
    calls.push(body.params);
    const payload={query_membership_and_credits:{userId:'sensitive_account_id',availableRemainCredits:0,membershipType:'NORMAL'},
      who_am_i:{availableModels:{text_to_video:{defaultModel:'v',models:[{model:'v',arguments:[{name:'duration',allowedValues:['5']}]}]},omni_ref_video:{models:[omni]}}},
      text_to_video:{generationId:'paid_123',status:'submitted',creditsConsumed:20},
      file_upload:{ticket:'test-ticket',uploadUrl:uploadPolicy.target,expireAt:3600},
      omni_ref_video:{generationId:'with_refs_123',status:'submitted',creditsConsumed:20},
      query_tasks:{generationId:'paid_123',status:'COMPLETED',works:[{contentType:'video',url:'https://cdn.example/a.mp4'}]}}[body.params.name];
    return new Response('data: '+JSON.stringify({jsonrpc:'2.0',id:2,result:{content:[{type:'text',text:JSON.stringify(payload)}]}})+'\r\n\r\n',{headers:{'content-type':'text/event-stream'}});
  };
  const make=()=>createKlingAccountAdapter({env,fetchImpl,now:()=>clock}),api=make();
  const begin=async()=>{
    const u=new URL((await api.begin(a)).authorizationUrl);assert.equal(u.origin,'https://klingai.com');
    assert.equal(u.searchParams.get('code_challenge_method'),'S256');challenge=u.searchParams.get('code_challenge');
    return {code:'local_fixture',state:u.searchParams.get('state')};
  };
  return {root,env,make,api,begin,calls,uploads,uploadPolicy,omni,advance:n=>{clock+=n;},refresh:()=>refreshCount};
}

test('owner-bound one-time PKCE, sealed credentials, restarted instance, expiry, refresh and disconnect',async t=>{
  const s=await setup(t),p=await s.begin();
  await assert.rejects(s.api.complete(b,p),/STATE_INVALID/);
  await assert.rejects(s.api.complete(a,{...p,state:'wrong'}),/STATE_INVALID/);
  const results=await Promise.allSettled([s.api.complete(a,p),s.make().complete(a,p)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const encoded=await readFile(path.join(s.root,'web-accounts',a,'tokens'),'utf8');assert.doesNotMatch(encoded,/TEST_ACCESS|TEST_REFRESH/);
  const account=await s.make().account(a);
  assert.equal(account.balance,0);assert.equal(account.connected,true);assert.doesNotMatch(JSON.stringify(account),/sensitive_account_id|TEST_ACCESS/);
  assert.equal((await s.api.account(b)).connected,false);
  s.advance(121000);
  await Promise.all([s.api.account(a),s.make().account(a)]);assert.equal(s.refresh(),1);
  const {models}=await s.api.capabilities(a);assert.deepEqual(models[0].arguments[0].allowedValues,['5']);
  assert.equal((await s.api.disconnect(a)).providerRevoked,true);
  assert.equal((await s.api.account(a)).connected,false);
  const later=await s.begin();s.advance(601000);await assert.rejects(s.api.complete(a,later),/STATE_INVALID/);
});

test('only explicit submit invokes text_to_video; query preserves server-private original result location',async t=>{
  const s=await setup(t);await s.api.complete(a,await s.begin());
  await assert.rejects(s.api.submit(a,{model:'v',prompt:'dialogue',arguments:{image:'file.png'}}),/REQUEST_INVALID/);
  const binding=(await s.api.account(a)).accountBinding;
  assert.match(binding,/^[a-f0-9]{64}$/);
  await assert.rejects(s.api.submit(a,{model:'test-v',prompt:'dialogue'},'f'.repeat(64)),/ACCOUNT_CHANGED/);
  await assert.rejects(s.api.submit(a,{model:'test-v',prompt:'dialogue'}),/BINDING_REQUIRED/);
  const result=await s.api.submit(a,{model:'test-v',prompt:'dialogue',arguments:{duration:5,aspectRatio:'9:16',enableAudio:true}},binding);
  assert.deepEqual(result,{generationId:'paid_123',status:'submitted',creditsConsumed:20});
  assert.deepEqual(s.calls.find(c=>c.name==='text_to_video').arguments.arguments.map(x=>x.name),['prompt','duration','aspect_ratio','enable_audio']);
  assert.match((await s.api.query(a,result.generationId,binding)).outputUrl,/cdn\.example/);
  await assert.rejects(s.api.query(b,result.generationId,binding),/NOT_CONNECTED/);
  assert.equal(s.calls.filter(c=>c.name==='text_to_video').length,1);
});

test('isolated CLI homes and opt-in loopback account never share host credentials with another web user',async t=>{
  const s=await setup(t),local=path.join(s.root,'local');await mkdir(local);await writeFile(path.join(local,'.credentials'),'opaque fixture');
  const cli=path.join(s.root,'node_modules','@klingai','cli-cn','dist','cli.js');
  const env={...s.env,DRAMAGO_KLING_MODE:'local_preview',DRAMAGO_KLING_CLI_PATH:cli,
    DRAMAGO_PUBLIC_ORIGIN:'http://127.0.0.1:9988',DRAMAGO_KLING_LOCAL_HOME:local,DRAMAGO_KLING_LOCAL_OWNER:a};
  const run=async v=>{assert.equal(v.home,local);return {availableRemainCredits:8};};
  const make=()=>createKlingAccountAdapter({env,run});
  assert.equal((await make().account(a)).balance,8);assert.equal((await make().account(b)).connected,false);
  await assert.rejects(make().submit(a,{model:'test',prompt:'demo'}),/LOCAL_READ_ONLY/);
  env.DRAMAGO_PUBLIC_ORIGIN='https://dramago.cc';assert.equal((await make().account(a)).mode,'unavailable');
  env.DRAMAGO_KLING_MODE='cli';assert.equal((await make().account(a)).connected,false);
  const ownerDir=path.join(s.root,'cli-accounts',a);await mkdir(ownerDir,{recursive:true});await writeFile(path.join(ownerDir,'.credentials'),'opaque');
  assert.equal((await make().connection(a)).connected,true);assert.equal((await make().connection(b)).connected,false);
});

test('dedicated site client registration persists only its nonsecret ID with the exact HTTPS redirect',async t=>{
  const s=await setup(t);delete s.env.DRAMAGO_KLING_CLIENT_ID;
  let requests=0;const fake=async(url,opts)=>{
    requests++;assert.equal(url,'https://klingai.com/auth/register');const body=JSON.parse(opts.body);
    assert.deepEqual(body.redirect_uris,['https://dramago.cc/api/production/kling/callback']);
    assert.equal(body.token_endpoint_auth_method,'none');return json({client_id:'dramago-specific',redirect_uris:body.redirect_uris});
  };
  await registerKlingClient(s.env,fake);await registerKlingClient(s.env,fake);assert.equal(requests,1);
  assert.equal((await s.api.connection(a)).canConnect,true);
});

async function reference(root){
  const bytes=Buffer.from([137,80,78,71,13,10,26,10,0,1,2]);
  const file=path.join(root,'author-private-reference.png');await writeFile(file,bytes);
  return {path:file,name:'作者原名.png',contentType:'image/png',size:bytes.length,id:'private-fixture'};
}

test('Web OAuth sends approved stills by ticket, then one Omni call with ordered image slots; ordinary listing remains free',async t=>{
  const s=await setup(t);await s.api.complete(a,await s.begin());
  const cap=await s.api.capabilities(a),binding=(await s.api.account(a)).accountBinding;
  assert.equal(cap.referenceModels[0].maxReferenceImages,4);assert.equal(cap.models[0].model,'v');
  assert.equal(s.calls.some(x=>x.name==='file_upload'),false);
  const ref=await reference(s.root),request={model:s.omni.model,prompt:'参考图片1与图片2',arguments:{duration:5},referenceFiles:[ref,ref]};
  const done=await s.api.submit(a,request,binding);assert.equal(done.generationId,'with_refs_123');
  assert.deepEqual(s.uploads.map(x=>x.name),['reference-1.png','reference-2.png']);
  const tool=s.calls.find(x=>x.name==='omni_ref_video');assert.deepEqual(tool.arguments.inputs,[
    {name:'image_1',inputType:'URL',url:s.uploadPolicy.media},{name:'image_2',inputType:'URL',url:s.uploadPolicy.media}]);
  assert.deepEqual(Object.keys(done).sort(),['creditsConsumed','generationId','status']);
  assert.equal(s.calls.filter(x=>x.name==='text_to_video').length,0);
  assert.doesNotMatch(JSON.stringify(s.calls),/author-private|作者原名/);
});

test('unsupported model, missing slots, missing files, wrong binding and untrusted ticket/media hosts never submit a paid reference job',async t=>{
  const s=await setup(t);await s.api.complete(a,await s.begin());
  const ref=await reference(s.root),binding=(await s.api.account(a)).accountBinding;
  const request={model:s.omni.model,prompt:'参考图片1',referenceFiles:[ref]};
  await assert.rejects(s.api.submit(a,{...request,model:'other-model'},binding),/REFERENCE_MODE_UNAVAILABLE/);
  await assert.rejects(s.api.submit(a,request,'e'.repeat(64)),/ACCOUNT_CHANGED/);
  await assert.rejects(s.api.submit(a,{...request,referenceFiles:[{...ref,path:'relative.png'}]},binding),/REFERENCE_INVALID/);
  const slots=s.omni.inputs;s.omni.inputs=[];
  await assert.rejects(s.api.submit(a,request,binding),/REFERENCE_MODE_UNAVAILABLE/);s.omni.inputs=slots;
  assert.equal(s.calls.filter(x=>x.name==='file_upload').length,0);
  s.uploadPolicy.target='https://klingai.com.attacker.invalid/upload';
  await assert.rejects(s.api.submit(a,request,binding),/HOST_NOT_ALLOWED/);assert.equal(s.uploads.length,0);
  s.uploadPolicy.target='https://klingai.com/fixture-upload';s.uploadPolicy.media='https://127.0.0.1/nope';
  await assert.rejects(s.api.submit(a,request,binding),/HOST_NOT_ALLOWED/);
  assert.equal(s.calls.filter(x=>['omni_ref_video','text_to_video'].includes(x.name)).length,0);
});

test('CLI reference route passes vetted private local copies only to the official omni command, opt-in local preview required',async t=>{
  const s=await setup(t),local=path.join(s.root,'private');
  await mkdir(local);await writeFile(path.join(local,'.credentials'),'opaque test fixture');
  const env={...s.env,DRAMAGO_KLING_MODE:'local_preview',DRAMAGO_PUBLIC_ORIGIN:'http://127.0.0.1:9990',
    DRAMAGO_KLING_CLI_PATH:path.join(s.root,'dist','cli.js'),DRAMAGO_KLING_LOCAL_HOME:local,DRAMAGO_KLING_LOCAL_OWNER:a};
  const generations=[];
  const run=async({home,command,args})=>{
    if(command==='account')return {userId:1234,availableRemainCredits:20};
    if(command==='who_am_i')return {availableModels:{omni_ref_video:[s.omni],text_to_video:[]}};
    assert.equal(command,'omni_ref_video');const i=args.indexOf('--image');assert.ok(i>0);
    const file=args[i+1];assert.equal(path.dirname(file),home);assert.equal(path.basename(file),'reference-1.png');
    assert.equal((await readFile(file)).length,11);generations.push(file);
    return {generationId:'cli_123',status:'submitted'};
  };
  const api=createKlingAccountAdapter({env,run}),binding=(await api.account(a)).accountBinding;
  const request={model:s.omni.model,prompt:'参考人物',referenceFiles:[await reference(s.root)]};
  assert.deepEqual((await api.capabilities(a)).referenceModels.map(m=>[m.model,m.maxReferenceImages]),[[s.omni.model,4]]);
  await assert.rejects(api.submit(a,request,binding),/READ_ONLY/);
  assert.deepEqual(generations,[]);
  env.DRAMAGO_KLING_LOCAL_GENERATION='approved';
  await api.submit(a,request,binding);assert.equal(generations.length,1);
  await assert.rejects(readFile(generations[0]),{code:'ENOENT'});
});
