import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {constants} from 'node:fs';
import {mkdtemp,open,readFile,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {runInNewContext} from 'node:vm';
import {createFeedbackService,normalizeFeedback} from '../experiments/tencent-web-function/feedback-service.mjs';
import {createCredentialAccess,createFeedbackMailer,safeCredentialMetadata,SMTP_CREDENTIAL_FILE} from '../experiments/tencent-web-function/feedback-mailer.mjs';
import {createTransport as realTransport} from '../vendor/nodemailer-10.5.0/dist/esm/nodemailer.js';
import {createWebFunctionHandler} from '../experiments/tencent-web-function/handler.mjs';

const input=()=>({category:'suggestion',message:' 希望能更清楚地看到保存状态。 ',reply_email:' tester@example.invalid ',request_id:'b40f1265-84dd-47e8-9365-244234381b4a'});
const FEEDBACK_RECIPIENT='synthetic-test-mailbox'+'@qq.com';
const env={DRAMAGO_FEEDBACK_ENABLED:'approved',DRAMAGO_FEEDBACK_SMTP_USER:FEEDBACK_RECIPIENT,DRAMAGO_FEEDBACK_SMTP_SECRET_FILE:SMTP_CREDENTIAL_FILE};
const identity={sub:'synthetic-feedback-user'};
const serverReference='FB-0123456789ABCDEF01';
function cloud({status='reserved',canSend=true,finishError=false}={}){
  const calls=[];
  return{calls,invoke:async body=>{calls.push(structuredClone(body));if(body.action==='feedback_reserve')return{ok:true,status,can_send:canSend,reference_id:serverReference};if(finishError)throw Error('synthetic control failure');return{ok:true};}};
}
const code=expected=>error=>error.code===expected&&error.message===expected;

test('feedback normalizes only explicit form data and rejects routing, secret and header injection',()=>{
  assert.deepEqual(normalizeFeedback(input()),{...input(),message:'希望能更清楚地看到保存状态。',reply_email:'tester@example.invalid'});
  for(const extra of [{to:'other@example.invalid'},{subject:'override'},{content:'private work'},{api_key:'synthetic'}])assert.throws(()=>normalizeFeedback({...input(),...extra}),code('FEEDBACK_INVALID'));
  for(const change of [{message:''},{message:'a'.repeat(2001)},{category:'unknown'},{request_id:'bad id'},{reply_email:'x@example.invalid\r\nBcc: other@example.invalid'}])assert.throws(()=>normalizeFeedback({...input(),...change}),code('FEEDBACK_INVALID'));
  assert.throws(()=>normalizeFeedback({...input(),message:'API_KEY=synthetic-private-credential-123456'}),code('FEEDBACK_SECRET_DETECTED'));
  assert.throws(()=>normalizeFeedback({...input(),message:'Bearer synthetic-private-access-token-123456'}),code('FEEDBACK_SECRET_DETECTED'));
});

test('feedback reserves only metadata then sends explicit data to the fixed recipient once',async()=>{
  const control=cloud(),sent=[];
  const service=createFeedbackService({mailer:{available:true,send:async value=>sent.push(value)}});
  assert.equal(service.available,true);
  const result=await service.execute({body:input(),identity,cloudInvoke:control.invoke});
  assert.deepEqual(result,{ok:true,status:'accepted',request_id:input().request_id,reference_id:serverReference});
  assert.equal(sent.length,1);assert.deepEqual(sent[0],normalizeFeedback(input()));
  assert.equal(control.calls.length,2);assert.equal(control.calls[0].action,'feedback_reserve');
  assert.match(control.calls[0].message_hash,/^[a-f0-9]{64}$/u);
  assert.deepEqual(Object.keys(control.calls[0]).sort(),['action','message_hash','request_id']);
  assert.equal(control.calls[1].status,'sent');
  assert.equal(JSON.stringify(control.calls).includes('tester@example.invalid'),false);
  assert.equal(JSON.stringify(control.calls).includes('保存状态'),false);
});

test('duplicate sent feedback reuses the receipt without sending; pending and unknown never resend',async()=>{
  for(const status of ['sent','reserved','unknown','failed']){
    const control=cloud({status,canSend:false});let sends=0;
    const service=createFeedbackService({mailer:{available:true,send:async()=>sends++}});
    if(status==='sent')assert.equal((await service.execute({body:input(),identity,cloudInvoke:control.invoke})).deduplicated,true);
    else await assert.rejects(service.execute({body:input(),identity,cloudInvoke:control.invoke}),code(status==='reserved'?'FEEDBACK_PENDING':status==='unknown'?'FEEDBACK_OUTCOME_UNKNOWN':'FEEDBACK_DELIVERY_FAILED'));
    assert.equal(sends,0);assert.equal(control.calls.length,1);
  }
});

test('mail accepted but receipt write fails never reports a delivery failure or resends automatically',async()=>{
  const control=cloud({finishError:true});let sends=0;
  const service=createFeedbackService({mailer:{available:true,send:async()=>sends++}});
  const result=await service.execute({body:input(),identity,cloudInvoke:control.invoke});
  assert.equal(result.status,'accepted');assert.equal(result.receipt_recorded,false);assert.equal(sends,1);
});

test('unknown mail errors are scrubbed and marked unknown with no automatic retry',async()=>{
  const control=cloud();let sends=0;
  const service=createFeedbackService({mailer:{available:true,send:async()=>{sends++;throw Error('private upstream detail synthetic-secret');}}});
  await assert.rejects(service.execute({body:input(),identity,cloudInvoke:control.invoke}),code('FEEDBACK_OUTCOME_UNKNOWN'));
  assert.equal(sends,1);assert.equal(control.calls.at(-1).status,'unknown');
  assert.equal(JSON.stringify(control.calls).includes('synthetic-secret'),false);
});

test('unavailable feedback and absent verified identity do not reserve or send',async()=>{
  const control=cloud();
  await assert.rejects(createFeedbackService({}).execute({body:input(),identity,cloudInvoke:control.invoke}),code('FEEDBACK_UNAVAILABLE'));
  await assert.rejects(createFeedbackService({mailer:{available:true,send:async()=>{throw Error('must not send');}}}).execute({body:input(),identity:null,cloudInvoke:control.invoke}),code('AUTH_REQUIRED'));
  assert.equal(control.calls.length,0);
});

test('mail transport enforces TLS, no logging/files/URLs, one recipient and no raw secret in MIME',async()=>{
  let config,compiled,closed=0;
  const mailer=createFeedbackMailer({env,credentialReady:()=>true,loadCredential:async()=> 'synthetic-smtp-authorization',transportFactory:options=>{
    config=options;
    const stream=realTransport({streamTransport:true,buffer:true,disableFileAccess:true,disableUrlAccess:true});
    return{sendMail:async message=>{compiled=await stream.sendMail(message);return{accepted:[FEEDBACK_RECIPIENT]};},close:()=>closed++};
  }});
  assert.equal(mailer.available,true);await mailer.send(normalizeFeedback(input()));
  assert.equal(config.host,'smtp.qq.com');assert.equal(config.port,465);assert.equal(config.secure,true);
  assert.equal(config.tls.rejectUnauthorized,true);assert.equal(config.logger,false);assert.equal(config.debug,false);
  assert.equal(config.disableFileAccess,true);assert.equal(config.disableUrlAccess,true);
  assert.equal(config.auth.user,FEEDBACK_RECIPIENT);
  assert.deepEqual(compiled.envelope.to,[FEEDBACK_RECIPIENT]);assert.equal(compiled.envelope.from,FEEDBACK_RECIPIENT);
  const mime=compiled.message.toString('utf8');assert.match(mime,/Reply-To: tester@example.invalid/u);
  assert.equal(mime.includes('synthetic-smtp-authorization'),false);assert.equal(mime.includes('synthetic-feedback-user'),false);
  assert.equal(closed,1);
});

test('mail setup is opt-in and accepts only the dedicated systemd credential path',()=>{
  for(const value of [undefined,'','a@example.invalid',FEEDBACK_RECIPIENT+','+FEEDBACK_RECIPIENT,'x\r\nBcc: '+FEEDBACK_RECIPIENT]){
    const config={...env,DRAMAGO_FEEDBACK_SMTP_USER:value};
    assert.equal(createFeedbackMailer({env:config,credentialReady:()=>true}).available,false);
  }
  assert.equal(createFeedbackMailer({env:{},credentialReady:()=>true}).available,false);
  assert.equal(createFeedbackMailer({env:{...env,DRAMAGO_FEEDBACK_SMTP_SECRET_FILE:'/tmp/arbitrary'},credentialReady:()=>true}).available,false);
  assert.equal(createFeedbackMailer({env,credentialReady:()=>false}).available,false);
});

const credentialStat=(changes={})=>({isFile:()=>true,isSymbolicLink:()=>false,mode:0o100440,uid:0,size:16,dev:7,ino:42,...changes});
test('systemd credential metadata permits only root/service-owned 0440, 0400 or 0600 files',()=>{
  for(const mode of [0o400,0o440,0o600])for(const uid of [0,1234])assert.equal(safeCredentialMetadata(credentialStat({mode:0o100000|mode,uid}),1234),true);
  for(const mode of [0o000,0o200,0o640,0o660,0o444,0o604,0o644,0o777,0o1440,0o2440,0o4440])assert.equal(safeCredentialMetadata(credentialStat({mode:0o100000|mode}),1234),false);
  for(const change of [{uid:2222},{isFile:()=>false},{isSymbolicLink:()=>true},{size:7},{size:1025},{size:Infinity}])assert.equal(safeCredentialMetadata(credentialStat(change),1234),false);
});

test('credential readiness checks actual ACL read access only for the fixed credential path',async()=>{
  const calls=[];
  const allowed=createCredentialAccess({statFile:file=>{calls.push(['stat',file]);return credentialStat();},checkAccess:(file,mode)=>calls.push(['access',file,mode]),effectiveUid:()=>1234});
  assert.equal(allowed.credentialReady(SMTP_CREDENTIAL_FILE),true);
  assert.deepEqual(calls,[['stat',SMTP_CREDENTIAL_FILE],['access',SMTP_CREDENTIAL_FILE,constants.R_OK]]);
  calls.length=0;
  assert.equal(allowed.credentialReady('/tmp/arbitrary'),false);
  await assert.rejects(allowed.loadCredential('/tmp/arbitrary'),code('FEEDBACK_UNAVAILABLE'));
  assert.deepEqual(calls,[]);
  let opens=0;
  const denied=createCredentialAccess({statFile:()=>credentialStat(),checkAccess:()=>{throw Object.assign(Error('synthetic ACL denied'),{code:'EACCES'});},openFile:async()=>{opens++;},effectiveUid:()=>1234});
  assert.equal(denied.credentialReady(SMTP_CREDENTIAL_FILE),false);
  await assert.rejects(denied.loadCredential(SMTP_CREDENTIAL_FILE),code('FEEDBACK_UNAVAILABLE'));
  assert.equal(opens,0);
});

test('credential reader accepts synthetic ACL 0440 and rechecks metadata and identity after open',async t=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'dramago-credential-synthetic-'));
  t.after(async()=>{assert.equal(path.dirname(path.resolve(folder)),path.resolve(os.tmpdir()));await rm(folder,{recursive:true,force:true});});
  const synthetic=path.join(folder,'synthetic-only');
  await writeFile(synthetic,'synthetic-only-credential\n');
  let after=credentialStat(),reads=0,closed=0;
  const access=createCredentialAccess({statFile:()=>credentialStat(),checkAccess:()=>{},effectiveUid:()=>1234,openFile:async(file,flags)=>{
    assert.equal(file,SMTP_CREDENTIAL_FILE);assert.equal(flags,constants.O_RDONLY|(constants.O_NOFOLLOW||0));
    const handle=await open(synthetic,constants.O_RDONLY);
    return{stat:async()=>after,readFile:async options=>{reads++;return handle.readFile(options);},close:async()=>{closed++;await handle.close();}};
  }});
  assert.equal(access.credentialReady(SMTP_CREDENTIAL_FILE),true);
  assert.equal(await access.loadCredential(SMTP_CREDENTIAL_FILE),'synthetic-only-credential');
  assert.equal(reads,1);assert.equal(closed,1);
  for(const changed of [{mode:0o100644},{mode:0o100660},{isSymbolicLink:()=>true},{uid:2222},{size:1025},{dev:8},{ino:43}]){
    after=credentialStat(changed);
    await assert.rejects(access.loadCredential(SMTP_CREDENTIAL_FILE),code('FEEDBACK_UNAVAILABLE'));
  }
  assert.equal(reads,1);assert.equal(closed,8);
});

test('SMTP failures are classified without revealing credentials and timeout aborts the transport',async()=>{
  for(const error of [Object.assign(Error('synthetic-secret'),{code:'EAUTH'}),Object.assign(Error('synthetic-secret'),{code:'ESOCKET'}),Object.assign(Error('synthetic-secret'),{code:'ECONNECTION'})]){
    const mailer=createFeedbackMailer({env,credentialReady:()=>true,loadCredential:async()=> 'synthetic-smtp-authorization',transportFactory:()=>({sendMail:async()=>{throw error;},close(){}})});
    await assert.rejects(mailer.send(normalizeFeedback(input())),code(error.code==='EAUTH'?'FEEDBACK_DELIVERY_FAILED':'FEEDBACK_OUTCOME_UNKNOWN'));
  }
  let aborted=false;
  const mailer=createFeedbackMailer({env,credentialReady:()=>true,loadCredential:async()=> 'synthetic-smtp-authorization',timeoutMs:15,
    transportFactory:()=>({sendMail:message=>new Promise((resolve,reject)=>message.signal.addEventListener('abort',()=>{aborted=true;reject(Error('synthetic abort'));},{once:true})),close(){}})});
  await assert.rejects(mailer.send(normalizeFeedback(input())),code('FEEDBACK_OUTCOME_UNKNOWN'));assert.equal(aborted,true);
});

test('feedback concurrency is bounded and a pending reference cannot send twice',async()=>{
  const waiting=[],control=cloud(),service=createFeedbackService({mailer:{available:true,send:()=>new Promise(resolve=>waiting.push(resolve))}});
  const first=service.execute({body:input(),identity,cloudInvoke:control.invoke});
  const second=service.execute({body:{...input(),request_id:'other-feedback-reference-0002'},identity,cloudInvoke:control.invoke});
  try{
    await new Promise(resolve=>setImmediate(resolve));assert.equal(waiting.length,2);
    await assert.rejects(service.execute({body:input(),identity,cloudInvoke:control.invoke}),code('FEEDBACK_PENDING'));
    await assert.rejects(service.execute({body:{...input(),request_id:'third-feedback-reference-0003'},identity,cloudInvoke:control.invoke}),code('FEEDBACK_BUSY'));
  }finally{for(const resolve of waiting)resolve();await Promise.all([first,second]);}
});

test('feedback control-plane limits and failures do not send email or expose raw errors',async()=>{
  for(const [upstream,expected] of [['FEEDBACK_RATE_LIMITED','FEEDBACK_RATE_LIMITED'],['ETIMEDOUT','FEEDBACK_CONTROL_UNAVAILABLE']]){
    let sends=0;const service=createFeedbackService({mailer:{available:true,send:async()=>sends++}});
    await assert.rejects(service.execute({body:input(),identity,cloudInvoke:async()=>{throw Object.assign(Error('private synthetic diagnostic'),{code:upstream});}}),code(expected));
    assert.equal(sends,0);
  }
});

function webFeedbackFixture({enabled=true,appMain=null}={}){
  const audit=[],sent=[];const origin='https://dramago.cc';
  const handler=createWebFunctionHandler({env:{DRAMAGO_PUBLIC_ORIGIN:origin},
    feedbackMailer:{available:enabled,send:async body=>sent.push(body)},
    providerFetch:async()=>{throw Error('MODEL_MUST_NOT_BE_CALLED');},
    cloudFetch:async(url,options)=>{
      if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',client_id:'dramago-v14-preview-d5bhad4950a4',sub:identity.sub});
      const body=JSON.parse(options.body);audit.push(body);
      if(appMain)return Response.json(await appMain(body));
      if(body.action==='fingerprint')return Response.json({ok:true,subject_hash:createHash('sha256').update('dramago-gate-d:'+identity.sub).digest('hex'),access_allowed:true});
      if(body.action==='feedback_reserve')return Response.json({ok:true,can_send:true,status:'reserved',reference_id:serverReference});
      return Response.json({ok:true});
    }});
  const call=(path,{body={},csrf,auth=true,foreign=false}={})=>handler.handle(new Request(origin+path,{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json',origin:foreign?'https://outside.example.invalid':origin,'sec-fetch-site':'same-origin',...(auth?{authorization:'Bearer synthetic-local-access-token'}:{}),...(csrf?{cookie:'__Host-dramago_gate_d_csrf='+csrf,'x-dramago-csrf':csrf}:{})}}));
  return{call,audit,sent};
}

test('actual Web handler wires automatic feedback behind identity, origin and CSRF without any model key',async()=>{
  const f=webFeedbackFixture();
  const session=await(await f.call('/api/session')).json();assert.equal(session.feedback_available,true);
  assert.equal((await f.call('/api/feedback',{body:input(),auth:false})).status,401);
  assert.equal((await f.call('/api/feedback',{body:input(),foreign:true,csrf:session.csrf_token})).status,403);
  assert.equal((await f.call('/api/feedback',{body:input()})).status,403);
  assert.equal(f.sent.length,0);
  const response=await f.call('/api/feedback',{body:input(),csrf:session.csrf_token});
  assert.equal(response.status,200);assert.equal((await response.json()).status,'accepted');assert.equal(f.sent.length,1);
  assert.equal(JSON.stringify(f.audit).includes('保存状态'),false);
});

test('actual Web handler reports disabled mail honestly and does not reserve feedback',async()=>{
  const f=webFeedbackFixture({enabled:false});const session=await(await f.call('/api/session')).json();
  assert.equal(session.feedback_available,false);
  const response=await f.call('/api/feedback',{body:input(),csrf:session.csrf_token});
  assert.equal(response.status,503);assert.equal((await response.json()).error,'FEEDBACK_UNAVAILABLE');
  assert.equal(f.audit.some(row=>row.action.startsWith('feedback_')),false);assert.equal(f.sent.length,0);
});

async function actualFeedbackControl(){
  const require=createRequire(import.meta.url),rows=new Map();let queue=Promise.resolve();
  const collection=(name,map)=>({doc:id=>({get:async()=>({data:map.has(name+':'+id)?[{_id:id,...structuredClone(map.get(name+':'+id))}]:[]}),set:async value=>{map.set(name+':'+id,structuredClone(value));return{};},remove:async()=>map.delete(name+':'+id)})});
  const db={collection:name=>collection(name,rows),runTransaction:operation=>{
    const running=queue.then(async()=>{const next=new Map(structuredClone([...rows]));const result=await operation({collection:name=>collection(name,next)});rows.clear();for(const [key,value]of next)rows.set(key,value);return{result};});queue=running.catch(()=>{});return running;
  }};
  const sdk={SYMBOL_CURRENT_ENV:'synthetic',init:()=>({database:()=>db,auth:()=>({getUserInfo:()=>({uid:identity.sub,isAnonymous:false})})})};
  const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/index.js',import.meta.url),'utf8');
  const module={exports:{}};
  runInNewContext('(function(require,module,exports,process){'+source+'\n})')(
    name=>name==='@cloudbase/node-sdk'?sdk:require(name==='./core.js'?'../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js':name),
    module,module.exports,{env:{DRAMAGO_PUBLIC_BYOK_ENABLED:'approved'}});
  return{main:module.exports.main,rows};
}

test('real control implementation and Web feedback agree on independent server references and durable deduplication',async()=>{
  const app=await actualFeedbackControl(),f=webFeedbackFixture({appMain:app.main});
  const session=await(await f.call('/api/session')).json();
  const first=await f.call('/api/feedback',{body:input(),csrf:session.csrf_token});
  assert.equal(first.status,200,'The real control reference is not the client request UUID');
  const result=await first.json();assert.equal(result.request_id,input().request_id);assert.match(result.reference_id,/^FB-[A-F0-9]{18}$/u);
  const second=await f.call('/api/feedback',{body:input(),csrf:session.csrf_token});
  const duplicate=await second.json();assert.equal(second.status,200);assert.equal(duplicate.deduplicated,true);assert.equal(duplicate.reference_id,result.reference_id);
  assert.equal(f.sent.length,1);
  const records=[...app.rows.values()].filter(row=>row.type==='feedback');assert.equal(records.length,1);assert.equal(records[0].status,'sent');
  assert.equal(records[0].reference_id,result.reference_id);assert.equal(JSON.stringify(records).includes('保存状态'),false);assert.equal(JSON.stringify(records).includes('tester@example.invalid'),false);
});
