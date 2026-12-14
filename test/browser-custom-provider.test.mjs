import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright-core';

const root=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const chrome=[process.env.CHROME_PATH,process.env.DRAMAGO_TEST_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
const endpoint='https://llm.example.com/v1/chat/completions',writer='tenant-a-private-writer',validator='tenant-a-private-reviewer';
const fakeKey='synthetic-custom-key-browser-only';
const subjectA='a'.repeat(64),subjectB='b'.repeat(64),issuer='tencent-cloudbase:dramago-v14-preview-d5bhad4950a4';
const configuration={endpoint,writer_model_id:writer,validator_model_id:validator};
const review={findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,
  preserve_status:{hard_met:true,soft_met:true},promise_payoff_status:{met:true},negative_constraint_status:{met:true},candidate_internal_consistency:{consistent:true},candidate_story_memory:{}};

async function fixture(t,{customEnabled=true}={}){
  const calls=[],external=[],errors=[];let authorization=0,advertiseCustom=customEnabled;
  const server=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname.startsWith('/api/')){
      let raw='';for await(const chunk of req)raw+=chunk;
      const body=raw?JSON.parse(raw):{},account=req.headers.authorization==='Bearer synthetic-custom-account-a'?'a':req.headers.authorization==='Bearer synthetic-custom-account-b'?'b':null;
      calls.push({path:url.pathname,account,body,key:req.headers['x-dramago-provider-key'],csrf:req.headers['x-dramago-csrf']});
      res.setHeader('content-type','application/json');
      const send=(body,status=200)=>{res.statusCode=status;res.end(JSON.stringify(body));};
      if(!account){send({ok:false,error:'AUTH_REQUIRED'},401);return;}
      if(url.pathname==='/api/session'){send({ok:true,authenticated:true,subject_hash:account==='a'?subjectA:subjectB,mode:'cloudbase_email',csrf_token:`synthetic-csrf-${account}`,
        real_ai_enabled:true,ai_execution_mode:'byok',access_allowed:true,available_providers:['deepseek',...(advertiseCustom?['custom']:[])]});return;}
      if(url.pathname==='/api/logout'){send({ok:true});return;}
      if(url.pathname==='/api/authorize'){send({ok:true,authorization_id:`synthetic_custom_authorization_${++authorization}`,expires_at:Date.now()+60000});return;}
      if(url.pathname==='/api/provider'){
        send({ok:true,content:JSON.stringify(body.role==='validator'?review:{title:'A-private-custom-candidate',output_kind:'full',content:'你把朋友的信收回抽屉，在记事本上写下明天见面的地点。深夜的车站安静下来，你决定遵守约定，等天亮后亲自把事情说清楚。'}),
          usage:{prompt_tokens:20,completion_tokens:20},controlled:true});return;
      }
      send({ok:false,error:'SYNTHETIC_ROUTE_MISSING'},404);return;
    }
    if(url.pathname==='/blank'){res.setHeader('content-type','text/html');res.end('<!doctype html><title>Isolated custom provider fixture</title>');return;}
    try{
      const rel=url.pathname==='/'?'web/index.html':url.pathname==='/workbench.js'?'web/app.js':url.pathname==='/workbench.css'?'web/styles.css':url.pathname.slice(1),target=path.resolve(root,rel);
      if(!target.startsWith(root+path.sep))throw new Error('invalid static path');
      let content=await readFile(target);
      if(rel==='web/index.html')content=Buffer.from(content.toString().replace('<script src="/workbench.js" type="module"></script>','<script src="/browser-local/tencent-cloudbase-adapter.js"></script><script src="/browser-local/entry.mjs" type="module"></script>'));
      res.setHeader('content-type',rel.endsWith('.css')?'text/css':rel.endsWith('.webp')?'image/webp':/\.(js|mjs)$/u.test(rel)?'text/javascript':'text/html');res.end(content);
    }catch{res.statusCode=404;res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`,browser=await chromium.launch({executablePath:chrome,headless:true});
  const context=await browser.newContext({viewport:{width:1366,height:960}});
  t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await context.route('**/*',route=>{if(new URL(route.request().url()).origin===origin)return route.continue();external.push(route.request().url());return route.abort();});
  await context.addInitScript(()=>{
    window.syntheticCustomAccount='a';
    window.__DRAMAGO_TENCENT_CONFIG__={envId:'synthetic-env',functionName:'synthetic-function',transportProfile:'web_function',providerPreview:true};
    const auth={getLoginState:async()=>window.syntheticCustomAccount?{user:{uid:window.syntheticCustomAccount}}:null,
      getAccessToken:async()=>({accessToken:`synthetic-custom-account-${window.syntheticCustomAccount}`}),signOut:async()=>{window.syntheticCustomAccount=null;}};
    window.cloudbase={init:()=>({auth:()=>auth})};
    window.syntheticCustomSignIn=async account=>{
      window.syntheticCustomAccount=account;
      await new Promise(resolve=>{window.addEventListener('dramago:auth-ui-synced',resolve,{once:true});const channel=new BroadcastChannel('dramago_gate_d_auth_v1');channel.postMessage({type:'login',at:Date.now()});channel.close();});
    };
  });
  const page=await context.newPage();page.setDefaultTimeout(7000);page.on('pageerror',error=>errors.push(error.message));
  return{page,origin,calls,external,errors,setCustomEnabled:value=>{advertiseCustom=value;}};
}

async function settings(page){
  await page.locator('[data-action="open-settings"]:visible').first().click();
  await page.getByRole('heading',{name:'设置与作品备份',exact:true}).waitFor({state:'visible'});
}
async function closeSettings(page){
  await page.getByRole('button',{name:'关闭',exact:true}).click();
  await page.getByRole('heading',{name:'设置与作品备份',exact:true}).waitFor({state:'hidden'});
}
async function showAdvanced(page){
  await page.getByText('高级：自定义兼容接口',{exact:true}).click();
  await page.locator('.settings-test-tools[open]').waitFor({state:'visible'});
}

test('real Chrome custom settings and consent keep endpoint/model configuration private and keys transient',{skip:!chrome,timeout:60000},async t=>{
  const f=await fixture(t),{page}=f;
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');
  await settings(page);await showAdvanced(page);
  await page.getByLabel('在模型菜单中显示这个自定义服务',{exact:true}).check();
  await page.getByLabel('完整 API 请求地址',{exact:true}).fill(endpoint);
  await page.getByLabel('自定义写作模型 ID',{exact:true}).fill(writer);
  await page.getByLabel('自定义审核与规划模型 ID',{exact:true}).fill(validator);
  await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).fill(fakeKey);
  await page.getByLabel('整篇与续写的目标字数',{exact:true}).fill('100');
  await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.waitForFunction(async()=>!!(await window.DramaGoBrowser.request('/api/local/status')).provider.providers.find(row=>row.provider_id==='custom'));
  assert.deepEqual(await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');return s.meta('custom_provider_configuration');}),configuration);
  assert.notEqual(await page.locator('#taskModelSelection').inputValue(),`custom|${writer}`,'adding a custom service must not silently choose it');
  await page.locator('.model-preferences > summary').click();
  await page.getByLabel('本次 Writer 模型',{exact:true}).selectOption(`custom|${writer}`);
  await page.getByLabel('本次 Validator 模型',{exact:true}).selectOption(`custom|${validator}`);
  await page.locator('#ideaInput').fill('一个关于朋友来信、车站和明天赴约的合成虚构故事。');
  await page.locator('[data-action="generate"]').click();
  const consent=await page.getByRole('dialog').innerText();assert.ok(consent.includes(endpoint));assert.ok(consent.includes(writer));assert.ok(consent.includes(validator));assert.ok(!consent.includes(fakeKey));
  assert.equal(f.calls.filter(call=>call.path==='/api/authorize').length,0);
  await page.getByRole('button',{name:'取消',exact:true}).click();assert.equal(f.calls.filter(call=>call.path==='/api/provider').length,0);
  await page.locator('[data-action="generate"]').click();await page.getByRole('button',{name:'确认并继续',exact:true}).click();
  await page.locator('[data-action="adopt-candidate"]').waitFor({state:'visible'});
  const authorization=f.calls.find(call=>call.path==='/api/authorize');assert.equal(authorization.account,'a');assert.equal(authorization.key,undefined);assert.equal(authorization.body.execution_mode,'byok');
  assert.deepEqual(authorization.body.models.map(row=>row.role),['writer','format_repair_1','format_repair_2','validator']);
  for(const row of authorization.body.models){assert.equal(row.provider,'custom');assert.equal(row.endpoint,endpoint);assert.equal(row.model,row.role==='validator'?validator:writer);}
  const providerCalls=f.calls.filter(call=>call.path==='/api/provider');assert.deepEqual(providerCalls.map(call=>call.body.role),['writer','validator']);
  for(const call of providerCalls){assert.equal(call.account,'a');assert.equal(call.key,fakeKey);assert.equal(call.csrf,'synthetic-csrf-a');assert.equal(call.body.provider,'custom');assert.equal(call.body.endpoint,undefined);assert.equal(call.body.url,undefined);assert.equal(call.body.api_key,undefined);assert.ok(!JSON.stringify(call.body).includes(fakeKey));assert.ok(!JSON.stringify(call.body).includes(endpoint));}
  await page.locator('[data-action="adopt-candidate"]').click();
  const saved=await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs'),w=(await s.listWorks())[0];return{work:w,backup:await b.exportBackup(),shared:JSON.stringify({...localStorage,...sessionStorage})};});
  assert.equal(saved.work.current_version_id,saved.work.versions[0].id);assert.equal(saved.work.versions[0].status,'adopted');assert.ok(!saved.backup.includes(fakeKey));assert.ok(!saved.shared.includes(fakeKey));
  assert.ok(!saved.shared.includes(endpoint));assert.ok(!saved.shared.includes(writer));assert.ok(!saved.shared.includes(validator));

  await page.setViewportSize({width:390,height:844});await settings(page);await showAdvanced(page);
  await page.getByLabel('完整 API 请求地址',{exact:true}).scrollIntoViewIfNeeded();
  const mobile=await page.evaluate(()=>({viewport:innerWidth,scrollWidth:document.documentElement.scrollWidth,
    fields:[...document.querySelectorAll('.settings-test-tools input')].filter(input=>input.type!=='checkbox').map(input=>{const rect=input.getBoundingClientRect();return{x:rect.x,right:rect.right,fontSize:parseFloat(getComputedStyle(input).fontSize)};})}));
  assert.ok(mobile.scrollWidth<=mobile.viewport);assert.equal(mobile.fields.length,3);
  for(const field of mobile.fields){assert.ok(field.x>=0&&field.right<=390);assert.ok(field.fontSize>=14);}
  const screenshot=path.join(os.tmpdir(),`dramago-custom-settings-mobile-${Date.now()}.png`);await page.screenshot({path:screenshot});t.diagnostic(`Mobile custom settings screenshot: ${screenshot}`);
  await closeSettings(page);await settings(page);await page.getByRole('button',{name:'退出在线身份',exact:true}).click();
  await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated===false);
  await page.evaluate(()=>window.syntheticCustomSignIn('b'));await page.waitForSelector('#ideaInput');
  const accountB=await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');return{configuration:await s.meta('custom_provider_configuration'),works:await s.listWorks(),provider:(await window.DramaGoBrowser.request('/api/local/status')).provider,
    text:document.body.innerText,shared:JSON.stringify({...localStorage,...sessionStorage})};});
  assert.equal(accountB.configuration,undefined);assert.deepEqual(accountB.works,[]);assert.equal(accountB.provider.providers.some(row=>row.provider_id==='custom'),false);
  for(const marker of [endpoint,writer,validator,fakeKey,'A-private-custom-candidate']){assert.ok(!accountB.text.includes(marker));assert.ok(!accountB.shared.includes(marker));}
  await settings(page);await showAdvanced(page);assert.equal(await page.getByLabel('完整 API 请求地址',{exact:true}).inputValue(),'');assert.equal(await page.getByLabel('自定义写作模型 ID',{exact:true}).inputValue(),'');
  assert.equal(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).inputValue(),'');assert.match(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).getAttribute('placeholder'),/仅在本页保留/u);await closeSettings(page);
  await page.evaluate(()=>window.syntheticCustomSignIn('a'));await page.waitForSelector('#ideaInput');await settings(page);await showAdvanced(page);
  assert.equal(await page.getByLabel('完整 API 请求地址',{exact:true}).inputValue(),endpoint);assert.equal(await page.getByLabel('自定义写作模型 ID',{exact:true}).inputValue(),writer);
  assert.equal(await page.getByLabel('自定义审核与规划模型 ID',{exact:true}).inputValue(),validator);
  assert.equal(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).inputValue(),'');assert.match(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).getAttribute('placeholder'),/仅在本页保留/u);
  assert.deepEqual(f.external,[]);assert.deepEqual(f.errors,[]);assert.equal(f.calls.filter(call=>call.path==='/api/provider').length,2);
});

test('a closed custom feature exposes no settings, keys or models even if this account has saved configuration',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t,{customEnabled:false}),{page}=f;
  await page.goto(f.origin+'/blank');await page.evaluate(async({subject,issuer,configuration})=>{const s=await import('/browser-local/store.mjs');s.bindAccountStorage({subject,issuer});await s.meta('custom_provider_configuration',configuration);},{subject:subjectA,issuer,configuration});
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');
  assert.equal(await page.locator('#taskModelSelection option[value^="custom|"]').count(),0);
  await settings(page);assert.equal(await page.getByText('高级：自定义兼容接口',{exact:true}).count(),0);
  assert.equal(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).count(),0);
  assert.equal((await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/status'))).provider.providers.some(row=>row.provider_id==='custom'),false);
  assert.equal(f.calls.filter(call=>call.path==='/api/authorize'||call.path==='/api/provider').length,0);assert.deepEqual(f.external,[]);assert.deepEqual(f.errors,[]);
});

test('custom provider settings remain readable inside a390pixel viewport',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t),{page}=f;await page.setViewportSize({width:390,height:844});await page.goto(f.origin);await page.waitForSelector('#ideaInput');
  await settings(page);await showAdvanced(page);await page.getByLabel('在模型菜单中显示这个自定义服务',{exact:true}).check();
  await page.getByLabel('完整 API 请求地址',{exact:true}).fill(endpoint);await page.getByLabel('自定义写作模型 ID',{exact:true}).fill(writer);
  await page.getByLabel('自定义审核与规划模型 ID',{exact:true}).fill(validator);
  const card=page.locator('.settings-test-tools');await card.scrollIntoViewIfNeeded();
  const mobile=await page.evaluate(()=>({width:innerWidth,scrollWidth:document.documentElement.scrollWidth,
    fields:[...document.querySelectorAll('.settings-test-tools input')].filter(input=>input.type!=='checkbox').map(input=>{const box=input.getBoundingClientRect();return{x:box.x,right:box.right,fontSize:parseFloat(getComputedStyle(input).fontSize)};})}));
  assert.ok(mobile.scrollWidth<=390);assert.equal(mobile.fields.length,3);
  for(const field of mobile.fields){assert.ok(field.x>=0&&field.right<=390);assert.ok(field.fontSize>=14);}
  const screenshot=path.join(os.tmpdir(),'dramago-custom-settings-mobile-review.png');await card.screenshot({path:screenshot});t.diagnostic(`Mobile custom settings card screenshot: ${screenshot}`);
  assert.deepEqual(f.external,[]);assert.deepEqual(f.errors,[]);
});

test('a same-account session that disables custom providers removes old menus and clears the old custom key',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t),{page}=f;
  await page.goto(f.origin+'/blank');await page.evaluate(async({subject,issuer,configuration})=>{const s=await import('/browser-local/store.mjs');s.bindAccountStorage({subject,issuer});await s.meta('custom_provider_configuration',configuration);},{subject:subjectA,issuer,configuration});
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');await settings(page);
  await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).fill(fakeKey);await closeSettings(page);
  assert.equal((await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/status'))).provider.providers.some(row=>row.provider_id==='custom'),true);
  f.setCustomEnabled(false);await settings(page);
  assert.equal(await page.getByText('高级：自定义兼容接口',{exact:true}).count(),0);
  assert.equal((await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/status'))).provider.providers.some(row=>row.provider_id==='custom'),false);
  await closeSettings(page);assert.equal(await page.locator('#taskModelSelection option[value^="custom|"]').count(),0);
  f.setCustomEnabled(true);await settings(page);
  assert.match(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).getAttribute('placeholder'),/仅在本页保留/u);
  assert.deepEqual(await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');return s.meta('custom_provider_configuration');}),configuration,'a temporary server feature change must not delete the account saved configuration');
  assert.equal(f.calls.filter(call=>call.path==='/api/authorize'||call.path==='/api/provider').length,0);assert.deepEqual(f.external,[]);assert.deepEqual(f.errors,[]);
});

test('editing a custom endpoint requires a fresh key while entering both together binds that new key',{skip:!chrome,timeout:30000},async t=>{
  const f=await fixture(t),{page}=f,nextEndpoint='https://next.example.com/v1/chat/completions',finalEndpoint='https://final.example.com/v1/chat/completions',freshKey='synthetic-fresh-custom-key-browser';
  await page.goto(f.origin+'/blank');await page.evaluate(async({subject,issuer,configuration})=>{const s=await import('/browser-local/store.mjs');s.bindAccountStorage({subject,issuer});await s.meta('custom_provider_configuration',configuration);},{subject:subjectA,issuer,configuration});
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');await settings(page);
  await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).fill(fakeKey);await closeSettings(page);
  await settings(page);await showAdvanced(page);await page.getByLabel('完整 API 请求地址',{exact:true}).fill(nextEndpoint);await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.evaluate(({writer,validator})=>{
    window.endpointCredentialResult=null;
    window.endpointCredentialFlow=window.DramaGoBrowser.request('/api/generate',{method:'POST',body:JSON.stringify({brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'合成端点密钥绑定检查。',output_preferences:{target_length:100}},
      model_selection:{provider_id:'custom',writer_provider_id:'custom',writer_model_id:writer,validator_provider_id:'custom',validator_model_id:validator}})}).then(()=>{window.endpointCredentialResult={accepted:true};},error=>{window.endpointCredentialResult={code:error.code};});
  },{writer,validator});
  await page.waitForFunction(()=>window.endpointCredentialResult!==null||document.querySelector('[role="dialog"]')?.getClientRects().length);
  assert.equal((await page.evaluate(()=>window.endpointCredentialResult))?.code,'TEMPORARY_KEY_REQUIRED');
  assert.equal(f.calls.filter(call=>call.path==='/api/authorize'||call.path==='/api/provider').length,0);
  await settings(page);await showAdvanced(page);await page.getByLabel('完整 API 请求地址',{exact:true}).fill(finalEndpoint);
  await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).fill(freshKey);await page.getByRole('button',{name:'保存设置',exact:true}).click();
  await page.locator('.model-preferences > summary').click();
  await page.getByLabel('本次 Writer 模型',{exact:true}).selectOption(`custom|${writer}`);await page.getByLabel('本次 Validator 模型',{exact:true}).selectOption(`custom|${validator}`);
  await page.locator('#ideaInput').fill('关于来信、车站与明天赴约的合成虚构故事。');await page.locator('[data-action="generate"]').click();
  assert.ok((await page.getByRole('dialog').innerText()).includes(finalEndpoint));await page.getByRole('button',{name:'确认并继续',exact:true}).click();
  await page.locator('[data-action="adopt-candidate"]').waitFor({state:'visible'});
  const provider=f.calls.filter(call=>call.path==='/api/provider');assert.equal(provider.length,2);for(const call of provider)assert.equal(call.key,freshKey);
  assert.equal(f.calls.find(call=>call.path==='/api/authorize').body.models[0].endpoint,finalEndpoint);
  const stored=await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs'),b=await import('/browser-local/backup.mjs');return JSON.stringify({configuration:await s.meta('custom_provider_configuration'),backup:await b.exportBackup(),shared:{...localStorage,...sessionStorage}});});
  assert.ok(!stored.includes(fakeKey));assert.ok(!stored.includes(freshKey));assert.deepEqual(f.external,[]);assert.deepEqual(f.errors,[]);
});

test('cancelling an endpoint edit cannot attach the new endpoint key to the previously saved service',{skip:!chrome,timeout:20000},async t=>{
  const f=await fixture(t),{page}=f;
  await page.goto(f.origin+'/blank');await page.evaluate(async({subject,issuer,configuration})=>{const s=await import('/browser-local/store.mjs');s.bindAccountStorage({subject,issuer});await s.meta('custom_provider_configuration',configuration);},{subject:subjectA,issuer,configuration});
  await page.goto(f.origin);await page.waitForSelector('#ideaInput');await settings(page);await showAdvanced(page);
  await page.getByLabel('完整 API 请求地址',{exact:true}).fill('https://discarded.example.com/v1/chat/completions');
  await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).fill('synthetic-cancelled-endpoint-key');
  await closeSettings(page);await settings(page);await showAdvanced(page);
  assert.equal(await page.getByLabel('完整 API 请求地址',{exact:true}).inputValue(),endpoint);
  assert.match(await page.getByLabel('自定义 OpenAI 兼容接口 临时 API Key',{exact:true}).getAttribute('placeholder'),/仅在本页保留/u);
  assert.deepEqual(await page.evaluate(async()=>{const s=await import('/browser-local/store.mjs');return s.meta('custom_provider_configuration');}),configuration);
  assert.equal(f.calls.filter(call=>call.path==='/api/authorize'||call.path==='/api/provider').length,0);assert.deepEqual(f.external,[]);assert.deepEqual(f.errors,[]);
});
