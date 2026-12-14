import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createProductionJobs} from '../experiments/tencent-web-function/production-jobs.mjs';
import {quoteProduction} from '../browser-local/production-pricing.mjs';
import {saveProviderClip} from '../experiments/tencent-web-function/production-jobs-media.mjs';

const owner='a'.repeat(64),other='b'.repeat(64),model='kling-video-v3_0_omni';
const projectBody={requestId:'create',title:'不放葱',source:{text:'母女吃面',versionId:'v2'},
  shots:['A','B'].map(id=>({id,prompt:id+'镜头，没有换人',model,duration:3}))};
const approve=(projectId,requestId,maxCredits=27)=>({projectId,requestId,approved:true,maxCredits});
const rejects=(p,code)=>assert.rejects(p,e=>e.code===code);
async function fixture(t,{balance=300,uncertain=false,img,ffmpeg,failSecond=false}={}){
  const dir=await mkdtemp(path.join(tmpdir(),'dramago-jobs-'));
  let time=100000,hits=0,lookups=0,binding='d'.repeat(64),debit=26;
  const options={directory:dir,quote:quoteProduction,mediaHosts:['fixture.example'],now:()=>time,pollMs:10,ffmpeg,
    ...(ffmpeg?{}:{preflight:async()=>{}}),
    provider:{
      async account(){return {connected:true,balance,accountBinding:binding};},
      async capabilities(){return {models:[{model,arguments:[
        {name:'duration',allowedValues:['3','5']},{name:'resolution',allowedValues:['720p']},
        {name:'aspect_ratio',allowedValues:['9:16']},{name:'enable_audio',allowedValues:['true','false']},
      ]}]};},
      async submit(_owner,args,expected){assert.equal(expected,binding);
        assert.equal(args.arguments.aspect_ratio,'9:16');hits++;
        if(uncertain)throw new Error('lost response');
        return {generationId:'g'+hits,status:'submitted'};
      },
      async query(_owner,id,expected){assert.equal(expected,binding);lookups++;
        if(failSecond&&id==='g2')return {status:'failed',creditsConsumed:0};
        return {status:'COMPLETED',outputUrl:'https://fixture.example/'+id,creditsConsumed:debit};
      },
    },
    fetchImpl:async(_,opts)=>{assert.equal(opts.redirect,'error');return new Response(img??Buffer.from('0000ftypTEST'));},
  };
  const services=[];const instance=()=>{const service=createProductionJobs(options);services.push(service);return service;};
  t.after(async()=>{for(const s of services)s.close();await rm(dir,{recursive:true,force:true});});
  return {options,instance,advance:()=>{time+=210000;},link:b=>{binding=b;},debit:v=>{debit=v;},submissions:()=>hits,queries:()=>lookups};
}
test('immutable two-approval flow reuses sample, reserves once, restores after restart and enforces owner on assets',async t=>{
  const f=await fixture(t,{failSecond:true}),a=f.instance(),otherWorker=f.instance();
  const {project:{id}}=await a.execute(owner,'create',projectBody);
  assert.equal((await a.execute(owner,'create',projectBody)).project.id,id);
  await rejects(a.execute(owner,'create',{...projectBody,title:'new'}),'PRODUCTION_REQUEST_CONFLICT');
  await rejects(a.execute(other,'get',{projectId:id}),'PRODUCTION_NOT_FOUND');
  assert.equal((await a.execute(owner,'list')).projects[0].source.text,undefined);
  await rejects(a.execute(owner,'episode',approve(id,'episode-early')),'PRODUCTION_SAMPLE_APPROVAL_REQUIRED');
  await rejects(a.execute(owner,'sample',approve(id,'sample-cheap',26)),'PRODUCTION_BUDGET_EXCEEDED');
  const results=await Promise.all([a,otherWorker].map(w=>w.execute(owner,'sample',approve(id,'sample'))));
  assert.equal(results[0].project.creditsAuthorized,27);assert.equal(results[1].project.creditsAuthorized,27);
  await Promise.all([a.tick(),otherWorker.tick()]);assert.equal(f.submissions(),1);
  a.close();const b=f.instance();f.advance();await b.tick();
  let p=(await b.execute(owner,'get',{projectId:id})).project;
  assert.equal(p.status,'sample_review');assert.equal(p.creditsConsumed,26);
  const sampleId=p.sample.assetId;const original=await b.download(owner,id,sampleId);
  await rejects(b.download(other,id,sampleId),'PRODUCTION_NOT_FOUND');
  assert.equal((await readFile(original.path)).subarray(4,8).toString(),'ftyp');
  assert.equal((await b.execute(owner,'quote',{projectId:id,kind:'episode'})).quote.credits,27);
  assert.equal(p.creditsAuthorized,27);assert.equal(p.creditsCommitted,26);
  await rejects(b.execute(owner,'episode',{...approve(id,'over-project-cap'),projectBudget:52}),'PRODUCTION_BUDGET_EXCEEDED');
  await b.execute(owner,'episode',{...approve(id,'episode'),projectBudget:53});await b.tick();f.advance();await b.tick();
  p=(await b.execute(owner,'get',{projectId:id})).project;
  assert.equal(p.status,'attention');assert.equal(p.shots[0].assetId,sampleId);
  assert.equal(p.creditsCommitted,26);assert.equal(p.creditsAuthorized,54);
  await b.execute(owner,'redo',{...approve(id,'redo-one'),shotId:'B',projectBudget:53});await b.tick();f.advance();await b.tick();
  p=(await b.execute(owner,'get',{projectId:id})).project;
  assert.equal(f.submissions(),3);assert.equal(p.shots[0].assetId,sampleId);
  assert.equal(p.creditsAuthorized,81);assert.equal(p.creditsConsumed,52);assert.equal(p.creditsCommitted,52);
  assert.equal(p.error,'FFMPEG_UNAVAILABLE');assert.ok(p.assets.find(a=>a.kind==='pack'));
  const zipped=await readFile((await b.download(owner,id,p.assets.find(a=>a.kind==='pack').id)).path);
  assert.equal(zipped.readUInt32LE(),0x04034b50);assert.ok(zipped.includes(Buffer.from('shots/2.mp4')));
  assert.equal(p.assets.some(a=>'path' in a),false);
});
test('confirmed preparation failures cost zero and can be approved again within the original cap',async t=>{
  const f=await fixture(t,{balance:27}),s=f.instance(),original=f.options.provider.submit;
  const id=(await s.execute(owner,'create',projectBody)).project.id;
  await s.execute(owner,'sample',{...approve(id,'sample-free-fail'),projectBudget:27});
  const codes=['KLING_REFERENCE_TICKET_INVALID','KLING_REFERENCE_UPLOAD_FAILED','KLING_REFERENCE_HOST_NOT_ALLOWED',
    'KLING_REFERENCE_INVALID','KLING_REFERENCE_MODE_UNAVAILABLE','KLING_REQUEST_INVALID'];
  for(const code of codes){
    f.options.provider.submit=async()=>{throw Object.assign(new Error(code),{code});};
    await s.tick();const p=(await s.execute(owner,'get',{projectId:id})).project;
    assert.equal(p.sample.status,'failed');assert.equal(p.shots[0].error,code);
    assert.equal(p.creditsCommitted,0);assert.equal(p.creditsConsumed,0);assert.ok(p.creditsAuthorized>=27);
    await s.execute(owner,'redo',{...approve(id,'retry-'+code),shotId:'A',projectBudget:27});
  }
  f.options.provider.submit=original;await s.tick();f.advance();await s.tick();
  assert.equal(f.submissions(),1);
  const p=(await s.execute(owner,'get',{projectId:id})).project;
  assert.equal(p.sample.status,'succeeded');assert.equal(p.creditsConsumed,26);assert.equal(p.creditsCommitted,26);
});
test('a receipt without a final charge retains the estimate or a higher provisional debit',async t=>{
  for(const provisional of [0,31]){
    const f=await fixture(t),s=f.instance(),provider=f.options.provider;
    provider.submit=async()=>({generationId:'receipt',status:'submitted',creditsConsumed:provisional});
    provider.query=async()=>({status:'completed',outputUrl:'https://fixture.example/output'});
    const id=(await s.execute(owner,'create',projectBody)).project.id;
    await s.execute(owner,'sample',approve(id,'start'));await s.tick();f.advance();await s.tick();
    const p=(await s.execute(owner,'get',{projectId:id})).project;
    assert.equal(p.sample.status,'succeeded');assert.equal(p.creditsConsumed,null);assert.equal(p.creditsCommitted,Math.max(27,provisional));
  }
});
test('native-sound CN models submit the approved duration and standard single-output price without inventing an audio flag',async t=>{
  for(const [id,seconds,rate,hdr] of [
    ['kling-video-v4_0',30,10,true],['kling-video-v4_0_flash',20,6,false],['kling-video-v3_0_turbo',15,8,false],
  ]){
    const f=await fixture(t,{balance:500}),p=f.options.provider;
    const args=[{name:'duration',allowedValues:Array.from({length:seconds-2},(_,i)=>String(i+3))},
      {name:'aspect_ratio',allowedValues:['9:16']},{name:'resolution',allowedValues:['720p']},
      {name:'image_count',default:'1',allowedValues:['1','2']}];
    if(hdr)args.push({name:'hdr',default:'none',allowedValues:['none']});
    p.capabilities=async()=>({models:[{model:id,arguments:args}]});
    let sent;p.submit=async(_owner,request)=>{sent=request.arguments;return {generationId:'demo'};};
    const s=f.instance(),shot={...projectBody.shots[0],model:id,duration:seconds};
    const project=(await s.execute(owner,'create',{...projectBody,shots:[shot]})).project;
    const price=await s.execute(owner,'quote',{projectId:project.id,kind:'sample'});
    assert.equal(price.quote.credits,seconds*rate);
    await s.execute(owner,'sample',approve(project.id,'generate',seconds*rate));await s.tick();
    const expected={duration:String(seconds),aspect_ratio:'9:16',resolution:'720p'};
    if(hdr)expected.hdr='none';
    assert.deepEqual(sent,expected);
    await rejects(s.execute(owner,'create',{...projectBody,shots:[{...shot,duration:seconds+1}]}),'PRODUCTION_SHOT_INVALID');
    const silent=(await s.execute(owner,'create',{...projectBody,requestId:'silent',shots:[{...shot,audio:false}]})).project;
    assert.equal((await s.execute(owner,'quote',{projectId:silent.id,kind:'sample'})).quote.known,false);
    await rejects(s.execute(owner,'sample',approve(silent.id,'silent-charge',500)),'PRODUCTION_BUDGET_EXCEEDED');
  }
});
test('O1 without a sound argument accepts a silent five-second shot and rejects unsupported lengths',async t=>{
  const f=await fixture(t),provider=f.options.provider,id='kling-video-o1',s=f.instance();
  provider.capabilities=async()=>({models:[{model:id,arguments:[
    {name:'duration',allowedValues:['5','10']},{name:'aspect_ratio',allowedValues:['9:16']},{name:'resolution',allowedValues:['720p']},
  ]}]});
  let sent;provider.submit=async(_owner,request)=>{sent=request.arguments;return {generationId:'silent'};};
  const shot={...projectBody.shots[0],duration:5,model:id,audio:false};
  const project=(await s.execute(owner,'create',{...projectBody,shots:[shot]})).project;
  assert.equal((await s.execute(owner,'quote',{projectId:project.id,kind:'sample'})).quote.credits,30);
  await s.execute(owner,'sample',approve(project.id,'silent',30));await s.tick();
  assert.equal(sent.duration,'5');assert.ok(!('enable_audio' in sent));
  const sound=(await s.execute(owner,'create',{...projectBody,requestId:'sound',shots:[{...shot,audio:true}]})).project;
  await rejects(s.execute(owner,'sample',approve(sound.id,'sound-charge',300)),'PRODUCTION_BUDGET_EXCEEDED');
  for(const restricted of [id,'kling-video-v2_6','kling-video-v2_5']){
    await rejects(s.execute(owner,'create',{...projectBody,shots:[{...shot,model:restricted,duration:6}]}),'PRODUCTION_SHOT_INVALID');
  }
});
test('all 80 supported board shots can be saved and quoted without scheduling a charge',async t=>{
  const f=await fixture(t),s=f.instance();
  const shots=Array.from({length:80},(_,i)=>({...projectBody.shots[0],id:'shot-'+i}));
  const p=(await s.execute(owner,'create',{...projectBody,shots})).project;
  assert.equal(p.shots.length,80);
  assert.equal((await s.execute(owner,'quote',{projectId:p.id,kind:'sample'})).quote.credits,27);
  await s.tick();assert.equal(f.submissions(),0);
});
test('concurrent jobs across projects reserve the same balance, and unknown receipts are never resubmitted',async t=>{
  const f=await fixture(t,{balance:35,uncertain:true}),a=f.instance(),b=f.instance();
  const ids=[];for(let i=0;i<2;i++)ids.push((await a.execute(owner,'create',{...projectBody,requestId:'p'+i})).project.id);
  const replies=await Promise.allSettled([a,b].map((w,i)=>w.execute(owner,'sample',approve(ids[i],'s'+i))));
  assert.equal(replies.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(replies.find(r=>r.status==='rejected').reason.code,'KLING_BALANCE_INSUFFICIENT');
  const accepted=replies.find(r=>r.status==='fulfilled').value.project.id;
  await a.tick();a.close();f.advance();await b.tick();
  const unresolved=(await b.execute(owner,'get',{projectId:accepted})).project;
  assert.equal(unresolved.sample.status,'unknown');assert.equal(unresolved.creditsCommitted,27);assert.equal(unresolved.creditsConsumed,null);
  const otherId=ids.find(id=>id!==accepted);
  await rejects(b.execute(owner,'sample',approve(otherId,'again')),'KLING_BALANCE_INSUFFICIENT');
  await rejects(b.execute(owner,'redo',{...approve(accepted,'redo'),shotId:'A'}),'PRODUCTION_REDO_NOT_AVAILABLE');
  assert.equal(f.submissions(),1);assert.equal(f.queries(),0);
});
test('relinking never sends or polls against a different provider identity; original receipts resume after reconnect',async t=>{
  const f=await fixture(t),s=f.instance(),original='d'.repeat(64),different='e'.repeat(64);
  const id=(await s.execute(owner,'create',projectBody)).project.id;
  await s.execute(owner,'sample',approve(id,'a'));f.link(different);await s.tick();
  let p=(await s.execute(owner,'get',{projectId:id})).project;
  assert.equal(f.submissions(),0);assert.equal(p.sample.status,'failed');assert.equal(p.creditsConsumed,0);
  assert.equal(JSON.stringify(p).includes(original),false);
  await s.execute(owner,'redo',{...approve(id,'acceptB'),shotId:'A'});await s.tick();
  f.link(original);f.advance();await s.tick();
  p=(await s.execute(owner,'get',{projectId:id})).project;
  assert.equal(f.queries(),0);assert.equal(p.status,'attention');
  f.link(different);f.advance();await s.tick();
  assert.equal(f.queries(),1);assert.equal(f.submissions(),1);
  assert.equal((await s.execute(owner,'get',{projectId:id})).project.status,'sample_review');
});
test('later paid shots stop after an actual debit puts the approved batch over its ceiling',async t=>{
  const f=await fixture(t),s=f.instance(),shots=[...projectBody.shots,{...projectBody.shots[1],id:'C'}];
  const id=(await s.execute(owner,'create',{...projectBody,shots})).project.id;
  await s.execute(owner,'sample',approve(id,'sample'));await s.tick();f.advance();await s.tick();
  await s.execute(owner,'episode',approve(id,'episode',54));f.debit(30);
  await s.tick();assert.equal(f.submissions(),2);
  f.advance();await s.tick();
  const p=(await s.execute(owner,'get',{projectId:id})).project;
  assert.equal(f.submissions(),2);assert.equal(p.shots[2].error,'PRODUCTION_PREFLIGHT_CHANGED');
  assert.equal(p.creditsConsumed,56);
});
test('unavailable export tooling and unsupported account settings fail prior to authorization',async t=>{
  const f=await fixture(t),a=f.instance();
  const p=(await a.execute(owner,'create',{...projectBody,shots:[{...projectBody.shots[0],resolution:'1080p'}]})).project;
  await rejects(a.execute(owner,'sample',approve(p.id,'unsupported',50)),'KLING_SETTING_UNAVAILABLE');
  assert.equal((await a.execute(owner,'get',{projectId:p.id})).project.creditsAuthorized,0);
  f.options.preflight=async()=>{throw new Error('FFMPEG_UNAVAILABLE');};
  const b=f.instance();
  await rejects(b.execute(owner,'sample',approve(p.id,'denied',50)),'FFMPEG_UNAVAILABLE');
});
test('private reference images and continuity notes survive reopen/ZIP, without exposing paths or attaching images to unsupported models',async t=>{
  const f=await fixture(t),opt=f.options,capabilities=await opt.provider.capabilities(),oldSubmit=opt.provider.submit;
  const file=path.join(opt.directory,'original.png');await writeFile(file,'synthetic-png-bytes');
  opt.references={async resolve(w,id){
    if(w!==owner||id!=='photo')throw Object.assign(new Error('missing'),{code:'PRODUCTION_REFERENCE_NOT_FOUND'});
    return {id,name:'母亲.png',contentType:'image/png',path:file,size:19};
  }};
  const s=f.instance(),body={...projectBody,shots:[projectBody.shots[0]],referenceIds:['photo'],productionNotes:'母亲始终戴灰色围裙。'};
  await rejects(s.execute(other,'create',body),'PRODUCTION_REFERENCE_NOT_FOUND');
  let p=(await s.execute(owner,'create',body)).project;
  assert.deepEqual(p.references,[{id:'photo',name:'母亲.png'}]);assert.equal(JSON.stringify(p).includes(file),false);
  assert.equal(p.productionNotes,body.productionNotes);
  await rejects(s.execute(owner,'quote',{projectId:p.id,kind:'sample'}),'KLING_REFERENCE_MODE_UNAVAILABLE');
  await rejects(s.execute(owner,'sample',approve(p.id,'bad-ref')),'KLING_REFERENCE_MODE_UNAVAILABLE');
  opt.provider.capabilities=async()=>({...capabilities,referenceModels:[{...capabilities.models[0],maxReferenceImages:4}]});
  opt.provider.submit=async(w,params,binding)=>{
    assert.equal(params.referenceFiles[0].path,file);assert.ok(params.prompt.includes(body.productionNotes));
    return oldSubmit(w,params,binding);
  };
  for(const kind of ['sample','episode']){
    await s.execute(owner,kind,approve(p.id,kind));await s.tick();f.advance();await s.tick();
  }
  p=(await s.execute(owner,'get',{projectId:p.id})).project;
  const out=await s.download(owner,p.id,p.assets.find(a=>a.kind==='pack').id);
  const zip=await readFile(out.path);assert.ok(zip.includes(Buffer.from('references/1.png')));
  assert.ok(zip.includes(Buffer.from('synthetic-png-bytes')));assert.ok(!zip.includes(Buffer.from(file)));
});
test('vendor media CDNs match on DNS label boundaries without redirects or credential forwarding',async t=>{
  const directory=await mkdtemp(path.join(tmpdir(),'production-cdn-'));t.after(()=>rm(directory,{recursive:true,force:true}));
  const file=path.join(directory,'sample.mp4'),hosts=[];let fetched=0;
  const fetchImpl=async(_url,opts)=>{fetched++;assert.equal(opts.redirect,'error');assert.equal(opts.headers,undefined);return new Response(Buffer.from('0000ftypTEST'));};
  for(const name of ['https://p2-kling.klingai.com.evil.example/x','https://user@ali.a.yximgs.com/x','https://127.0.0.1/x','http://ali.a.yximgs.com/x']){
    await assert.rejects(saveProviderClip({url:name,file,hosts,fetchImpl}),/MEDIA_HOST_NOT_ALLOWED/);
  }
  assert.equal(fetched,0);await saveProviderClip({url:'https://static--19.klingai-cdn-aws.com/video',file,hosts,fetchImpl});assert.equal(fetched,1);
});
test('renders a real MP4 episode with native audio and a readable standalone ZIP', {skip:!process.env.DRAMAGO_TEST_FFMPEG}, async t=>{
  const ffmpeg=process.env.DRAMAGO_TEST_FFMPEG,dir=await mkdtemp(path.join(tmpdir(),'production-fixture-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));const clip=path.join(dir,'native.mp4');
  execFileSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','color=s=180x320:r=24:d=3',
    '-f','lavfi','-i','sine=frequency=330:duration=3','-c:v','libx264','-c:a','aac',clip]);
  const f=await fixture(t,{img:await readFile(clip),ffmpeg}),s=f.instance();
  const id=(await s.execute(owner,'create',projectBody)).project.id;
  for(const kind of ['sample','episode']){
    await s.execute(owner,kind,approve(id,kind));await s.tick();f.advance();await s.tick();
  }
  const p=(await s.execute(owner,'get',{projectId:id})).project;
  assert.equal(p.status,'complete');assert.equal(f.submissions(),2);
  const file=await s.download(owner,id,p.assets.find(a=>a.kind==='episode').id);
  const check=execFileSync(ffmpeg,['-v','error','-i',file.path,'-map','0:a:0','-f','null','-','-progress','pipe:1']).toString();
  assert.match(check,/out_time_us=6\d{6}/);
  const pack=await s.download(owner,id,p.assets.find(a=>a.kind==='pack').id);
  const zip=await readFile(pack.path);
  assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length-12),3);
});

