import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {chromium} from 'playwright-core';

const root=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const chrome=[process.env.CHROME_PATH,process.env.DRAMAGO_TEST_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
const subjectA='a'.repeat(64),subjectB='b'.repeat(64),fakeKey='synthetic-fake-provider-key-for-entry-only';
const issuer='tencent-cloudbase:dramago-v14-preview-d5bhad4950a4';
const review={findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,preserve_status:{hard_met:true,soft_met:true},promise_payoff_status:{met:true},negative_constraint_status:{met:true},candidate_internal_consistency:{consistent:true},candidate_story_memory:{}};

async function fixture(t,{initialAccount=null}={}){
  const apiCalls=[],external=[],pageErrors=[];let heldWriter=null,holdNextWriter=false,heldSession=null,holdNextSession=false,nextSessionError=null,authorization=0;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname.startsWith('/api/')){
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=raw?JSON.parse(raw):{},account=req.headers.authorization==='Bearer synthetic-access-token-account-a'?'account-a':req.headers.authorization==='Bearer synthetic-access-token-account-b'?'account-b':null;
      apiCalls.push({path:url.pathname,account,body,key:req.headers['x-dramago-provider-key'],csrf:req.headers['x-dramago-csrf']});
      res.setHeader('content-type','application/json');
      if(!account){res.statusCode=401;res.end(JSON.stringify({ok:false,error:'AUTH_REQUIRED'}));return;}
      if(url.pathname==='/api/session'){const error=nextSessionError;nextSessionError=null;if(holdNextSession){holdNextSession=false;await new Promise(resolve=>{heldSession={release:resolve};});}if(error){res.statusCode=401;res.end(JSON.stringify({ok:false,error}));return;}res.end(JSON.stringify({ok:true,authenticated:true,subject_hash:account==='account-a'?subjectA:subjectB,mode:'cloudbase_email',csrf_token:`synthetic-csrf-${account}`,real_ai_enabled:true,ai_execution_mode:'byok',access_allowed:true,available_providers:['deepseek']}));return;}
      if(url.pathname==='/api/logout'){res.end(JSON.stringify({ok:true}));return;}
      if(url.pathname==='/api/authorize'){res.end(JSON.stringify({ok:true,authorization_id:`authorization_synthetic_${++authorization}`,expires_at:Date.now()+60000}));return;}
      if(url.pathname==='/api/provider'){
        if(body.role==='writer'&&holdNextWriter){holdNextWriter=false;await new Promise(resolve=>{heldWriter={release:resolve};});}
        const late=body.brief?.user_instruction?.includes('late-entry-marker');
        const content=body.role==='validator'?review:{title:late?'late-entry-marker':'A-private-generated-title',output_kind:'full',content:late?'late-entry-marker旧账号响应不能显示在新账号。':'你收好朋友留下的信，决定明天再讨论。夜色深沉，你把信封放回抽屉，写下第二天见面的地点。'};
        res.end(JSON.stringify({ok:true,content:JSON.stringify(content),usage:{prompt_tokens:10,completion_tokens:10},controlled:true}));return;
      }
      res.statusCode=404;res.end(JSON.stringify({ok:false,error:'SYNTHETIC_ROUTE_MISSING'}));return;
    }
    if(url.pathname==='/blank'){res.setHeader('content-type','text/html');res.end('<!doctype html><title>Seed isolated browser data</title>');return;}
    try{
      const rel=url.pathname==='/'?'web/index.html':url.pathname==='/workbench.js'?'web/app.js':url.pathname==='/workbench.css'?'web/styles.css':url.pathname.slice(1),target=path.resolve(root,rel);
      if(!target.startsWith(root+path.sep))throw Error('invalid path');
      let data=await readFile(target);
      if(rel==='web/index.html')data=Buffer.from(data.toString().replace('<script src="/workbench.js" type="module"></script>','<script src="/browser-local/tencent-cloudbase-adapter.js"></script><script src="/browser-local/entry.mjs" type="module"></script>'));
      res.setHeader('content-type',rel.endsWith('.css')?'text/css':rel.endsWith('.webp')?'image/webp':/\.(js|mjs)$/u.test(rel)?'text/javascript':'text/html');res.end(data);
    }catch{res.statusCode=404;res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`,browser=await chromium.launch({executablePath:chrome,headless:true});
  const context=await browser.newContext({viewport:{width:1366,height:960}});
  t.after(async()=>{heldWriter?.release();heldSession?.release();await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await context.route('**/*',route=>{if(new URL(route.request().url()).origin===origin)return route.continue();external.push(route.request().url());return route.abort();});
  await context.addInitScript(({initialAccount})=>{
    window.syntheticCloudAccount=initialAccount;
    window.__DRAMAGO_TENCENT_CONFIG__={envId:'synthetic-env',functionName:'synthetic-function',transportProfile:'web_function',providerPreview:true};
    const auth={getLoginState:async()=>window.syntheticCloudAccount?{user:{uid:window.syntheticCloudAccount}}:null,
      getAccessToken:async()=>{if(window.syntheticHoldNextToken){window.syntheticHoldNextToken=false;window.syntheticTokenHeld=true;await new Promise(resolve=>{window.syntheticReleaseToken=resolve;});}return{accessToken:`synthetic-access-token-${window.syntheticCloudAccount}`};},
      getVerification:async()=>({is_user:true,verification_id:'synthetic-verification'}),
      signInWithEmail:async({email})=>{window.syntheticCloudAccount=email.startsWith('b@')?'account-b':'account-a';},
      signOut:async()=>{window.syntheticCloudAccount=null;}};
    window.cloudbase={init:()=>({auth:()=>auth})};
    window.syntheticSignInB=async()=>{await auth.signInWithEmail({email:'b@example.test'});await new Promise(resolve=>{window.addEventListener('dramago:auth-ui-synced',resolve,{once:true});const channel=new BroadcastChannel('dramago_gate_d_auth_v1');channel.postMessage({type:'login',at:Date.now()});channel.close();});};
  },{initialAccount});
  const page=await context.newPage();page.setDefaultTimeout(7000);page.on('pageerror',error=>pageErrors.push(error.message));
  return{page,origin,apiCalls,external,pageErrors,holdWriter:()=>{holdNextWriter=true;},held:()=>heldWriter,holdSession:(error=null)=>{holdNextSession=true;nextSessionError=error;},heldSession:()=>heldSession};
}
const settings=page=>page.locator('.rail-secondary [data-action="open-settings"]').click();
const closeSettings=page=>page.getByRole('button',{name:'关闭',exact:true}).click();
async function waitUntil(read,accept,description){const deadline=Date.now()+7000;while(Date.now()<deadline){const value=await read();if(accept(value))return value;await new Promise(resolve=>setTimeout(resolve,25));}throw Error(`Timed out: ${description}`);}

test('actual production entry isolates accounts, sends only temporary header credentials and rejects a late account response',{skip:!chrome,timeout:45000},async t=>{
  const f=await fixture(t),{page}=f;
  await page.goto(f.origin+'/blank');
  await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');await s.newWork('legacy-private-marker');});
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');

  await t.test('signed-out bootstrap reads status without unlocking or revealing shared legacy works',async()=>{
    const result=await page.evaluate(async()=>{
      const s=await import('/browser-local/store.mjs');let code;try{await s.listWorks();}catch(e){code=e.code;}
      return{code,account:window.DramaGoBrowser.accountState(),status:await window.DramaGoBrowser.request('/api/local/status'),works:await window.DramaGoBrowser.request('/api/local/works')};
    });
    assert.equal(result.code,'ACCOUNT_STORAGE_LOCKED');assert.equal(result.account.authenticated,false);assert.equal(result.status.account_storage_locked,true);assert.deepEqual(result.works,{works:[]});assert.ok(!await page.locator('body').innerText().then(text=>text.includes('legacy-private-marker')));assert.deepEqual(f.pageErrors,[]);
  });

  await t.test('real adapter login binds the BFF-verified subject and keeps legacy works hidden',async()=>{
    await settings(page);await page.getByRole('button',{name:'登录并打开私人作品',exact:true}).click();
    await page.getByLabel('邮箱',{exact:true}).fill('a@example.test');await page.getByRole('button',{name:'发送验证码',exact:true}).click();
    await page.getByLabel('六位验证码',{exact:true}).fill('123456');await page.getByRole('button',{name:'验证并登录',exact:true}).click();
    await page.waitForFunction(()=>window.DramaGoBrowser?.accountState().authenticated===true);
    await page.waitForSelector('#ideaInput');
    assert.equal(await page.locator('.app-shell').evaluate(shell=>shell.inert),false,'successful login must restore access to the workbench');
    const works=await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/works'));assert.deepEqual(works,{works:[]});
    assert.ok(f.apiCalls.some(call=>call.path==='/api/session'&&call.account==='account-a'));assert.ok(!await page.locator('body').innerText().then(text=>text.includes('legacy-private-marker')));
  });

  await t.test('settings holds the fake key only in memory and Writer plus Validator use the real adapter header',async()=>{
    await settings(page);await page.getByLabel('整篇与续写的目标字数',{exact:true}).fill('100');
    await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).fill(fakeKey);
    await page.getByRole('button',{name:'保存设置',exact:true}).click();
    await page.locator('#ideaInput').fill('一个关于明天赴约的合成故事，主角主动保存朋友来信。');
    await page.locator('[data-action="generate"]').click();await page.getByRole('button',{name:'确认并继续',exact:true}).click();
    await waitUntil(()=>page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');const w=(await s.listWorks())[0];return{status:w?.tasks?.at(-1)?.status,runs:w?.validation_runs?.length||0};}),value=>value.status==='completed'&&value.runs===1,'Writer and Validator persisted');
    const providerCalls=f.apiCalls.filter(call=>call.path==='/api/provider');assert.deepEqual(providerCalls.map(call=>call.body.role),['writer','validator']);
    for(const call of providerCalls){assert.equal(call.key,fakeKey);assert.equal(call.account,'account-a');assert.equal(call.csrf,'synthetic-csrf-account-a');assert.ok(!JSON.stringify(call.body).includes(fakeKey));assert.equal(call.body.execution_mode,'byok');}
    const state=await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs');return{works:await s.listWorks(),backup:await b.exportBackup(),storage:JSON.stringify({...localStorage,...sessionStorage}),passwordValues:[...document.querySelectorAll('input[type=password]')].map(input=>input.value)};});
    assert.equal(state.works.length,1);assert.equal(state.works[0].versions.length,1);assert.equal(state.works[0].versions[0].status,'candidate');assert.ok(!state.backup.includes(fakeKey));assert.ok(!state.storage.includes(fakeKey));assert.deepEqual(state.passwordValues,[]);
  });

  await t.test('logout clears the visible private work and key; account B stays empty when A responds late',async()=>{
    f.holdWriter();
    await page.evaluate(()=>{window.lateEntryResult=null;window.lateEntryFlow=(async()=>{try{const created=await window.DramaGoBrowser.request('/api/generate',{method:'POST',body:JSON.stringify({brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'late-entry-marker',output_preferences:{target_length:100}}})});await window.DramaGoBrowser.request(`/api/tasks/${created.task.id}/write`,{method:'POST',body:'{}'});window.lateEntryResult={accepted:true};}catch(e){window.lateEntryResult={code:e.code};}})();});
    await page.getByRole('button',{name:'确认并继续',exact:true}).click();await waitUntil(async()=>!!f.held(),Boolean,'held A Writer request');
    await settings(page);await page.getByRole('button',{name:'退出在线身份',exact:true}).click();
    await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated===false);
    const locked=await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');let code;try{await s.listWorks();}catch(e){code=e.code;}return{code,text:document.body.textContent,keyFields:[...document.querySelectorAll('input[type=password]')].map(input=>input.value)};});
    assert.equal(locked.code,'ACCOUNT_STORAGE_LOCKED');assert.ok(!locked.text.includes('A-private-generated-title'));assert.ok(!locked.text.includes('legacy-private-marker'));assert.deepEqual(locked.keyFields,[]);
    await page.evaluate(()=>window.syntheticSignInB());await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated===true);await page.waitForSelector('#ideaInput');
    assert.deepEqual(await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/works')),{works:[]});
    f.held().release();await page.waitForFunction(()=>window.lateEntryResult!==null);
    assert.equal((await page.evaluate(()=>window.lateEntryResult)).code,'STORAGE_SCOPE_CHANGED');
    assert.deepEqual(await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/works')),{works:[]});assert.ok(!await page.locator('body').innerText().then(text=>text.includes('late-entry-marker')));
    await settings(page);assert.equal(await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).inputValue(),'');assert.match(await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).getAttribute('placeholder'),/仅在本页保留/u);await closeSettings(page);
    const before=f.apiCalls.filter(call=>call.path==='/api/provider').length;
    const error=await page.evaluate(async()=>{try{await window.DramaGoBrowser.request('/api/generate',{method:'POST',body:JSON.stringify({brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'B must provide own key'}})});return null;}catch(e){return e.code;}});
    assert.equal(error,'TEMPORARY_KEY_REQUIRED');assert.equal(f.apiCalls.filter(call=>call.path==='/api/provider').length,before);
    assert.deepEqual(f.external,[]);assert.deepEqual(f.pageErrors,[]);
  });
});

test('initial signed-in production entry preserves an unsaved draft across same-subject session refresh',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t,{initialAccount:'account-a'}),{page}=f;
  await page.goto(f.origin+'/blank');
  const workId=await page.evaluate(async({subject,issuer})=>{const s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs');s.requireAccountStorage();s.bindAccountStorage({subject,issuer});const w=await s.newWork('A-existing-private-work');await d.saveVersion(w.id,{source_version_id:null,title:w.title,content:'A保存过的正式正文。'});return w.id;},{subject:subjectA,issuer});
  await page.goto(`${f.origin}/?work_id=${workId}`);await page.waitForSelector('#bodyEditor');
  await page.locator('#bodyEditor').fill('A-unsaved-private-draft不能被同账号刷新清空。');
  await settings(page);await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).fill(fakeKey);await closeSettings(page);
  assert.equal(await page.locator('#bodyEditor').inputValue(),'A-unsaved-private-draft不能被同账号刷新清空。');
  await settings(page);assert.match(await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).getAttribute('placeholder'),/已设置临时 Key/u);await closeSettings(page);
  assert.equal(await page.locator('#bodyEditor').inputValue(),'A-unsaved-private-draft不能被同账号刷新清空。');assert.equal(await page.locator('#headerWorkTitle').textContent(),'A-existing-private-work');
  assert.deepEqual(f.external,[]);assert.deepEqual(f.pageErrors,[]);
});

test('a stale account session response cannot unlock private storage after logout',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t,{initialAccount:'account-a'}),{page}=f;
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');
  f.holdSession();await settings(page);await waitUntil(async()=>!!f.heldSession(),Boolean,'held account A session refresh');
  await page.evaluate(()=>window.DramaGoCloudAdapter.http('/auth/logout',{}));
  assert.equal(await page.evaluate(()=>window.DramaGoBrowser.accountState().authenticated),false);
  const response=page.waitForResponse(value=>value.url()===f.origin+'/api/session');f.heldSession().release();await(await response).finished();
  await page.waitForTimeout(100);
  const result=await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');let code;try{await s.listWorks();}catch(e){code=e.code;}return{account:window.DramaGoBrowser.accountState(),code};});
  assert.equal(result.account.authenticated,false,'an old session response must not restore the account after logout');assert.equal(result.code,'ACCOUNT_STORAGE_LOCKED');assert.deepEqual(f.external,[]);
});

test('account switching during SDK token lookup cannot transmit the previous account key or work under the new token',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t,{initialAccount:'account-a'}),{page}=f;await page.goto(f.origin);await page.waitForSelector('#ideaInput');
  await settings(page);await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).fill(fakeKey);await closeSettings(page);
  await page.evaluate(()=>{window.preparedEntryTask=null;window.prepareEntryTask=window.DramaGoBrowser.request('/api/generate',{method:'POST',body:JSON.stringify({brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'A-private-token-lookup-marker',output_preferences:{target_length:100}}})}).then(value=>{window.preparedEntryTask=value.task;});});
  await page.getByRole('button',{name:'确认并继续',exact:true}).click();await page.waitForFunction(()=>!!window.preparedEntryTask);
  await page.evaluate(()=>{window.syntheticHoldNextToken=true;window.tokenLookupResult=null;window.tokenLookupFlow=window.DramaGoBrowser.request(`/api/tasks/${window.preparedEntryTask.id}/write`,{method:'POST',body:'{}'}).then(()=>{window.tokenLookupResult={accepted:true};},e=>{window.tokenLookupResult={code:e.code};});});
  await page.waitForFunction(()=>window.syntheticTokenHeld===true);await page.evaluate(()=>window.syntheticSignInB());
  assert.equal(await page.evaluate(()=>window.syntheticCloudAccount),'account-b');assert.deepEqual(await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/works')),{works:[]});
  await page.evaluate(()=>window.syntheticReleaseToken());await page.waitForFunction(()=>window.tokenLookupResult!==null);
  assert.equal((await page.evaluate(()=>window.tokenLookupResult)).code,'STORAGE_SCOPE_CHANGED');
  assert.equal(f.apiCalls.filter(call=>call.path==='/api/provider').length,0,'old key and old work must be rejected before crossing the network');assert.deepEqual(f.external,[]);
});

test('a stale A authentication failure cannot sign out a newer B login broadcast',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t,{initialAccount:'account-a'}),{page}=f;await page.goto(f.origin);await page.waitForSelector('#ideaInput');
  f.holdSession('AUTH_INVALID');await settings(page);await waitUntil(async()=>!!f.heldSession(),Boolean,'held failing A session');
  await page.evaluate(()=>{window.rapidLoginDone=false;window.rapidLoginFlow=window.syntheticSignInB().then(()=>{window.rapidLoginDone=true;});});
  await page.waitForFunction(()=>window.syntheticCloudAccount==='account-b');f.heldSession().release();await page.waitForFunction(()=>window.rapidLoginDone);
  await page.waitForTimeout(100);
  const result=await page.evaluate(()=>({sdkAccount:window.syntheticCloudAccount,account:window.DramaGoBrowser.accountState()}));
  assert.equal(result.sdkAccount,'account-b','a stale 401 for A must not invoke signOut on B');assert.equal(result.account.authenticated,true);assert.ok(f.apiCalls.some(call=>call.path==='/api/session'&&call.account==='account-b'));assert.deepEqual(f.external,[]);
});
