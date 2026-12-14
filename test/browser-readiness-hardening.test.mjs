import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright-core';

const root=fileURLToPath(new URL('../',import.meta.url));
const chrome=[process.env.CHROME_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'].filter(Boolean).find(existsSync);
const issuer='tencent-cloudbase:dramago-v14-preview-d5bhad4950a4';
async function fixture(t,{signedIn=true,missingSdk=false,feedbackAvailable=true,feedbackFault=null,writerFault='429',sessionFaultOnLoad=false}={}){
  const state={sessionFault:sessionFaultOnLoad,providerCalls:0,feedbackCalls:[],authorizeCalls:0,authorizeBodies:[],external:[]};
  const server=createServer(async(req,res)=>{
    try{
      const pathname=new URL(req.url,'http://localhost').pathname;
      const rel=pathname==='/'?'web/index.html':pathname==='/workbench.js'?'web/app.js':pathname==='/workbench.css'?'web/styles.css':pathname.slice(1),target=path.resolve(root,rel);
      if(!target.startsWith(root))throw Error('path');
      let data=await readFile(target);
      if(rel==='web/index.html')data=Buffer.from(data.toString().replace('<script src="/workbench.js" type="module"></script>',
        '<script>window.__DRAMAGO_TENCENT_CONFIG__={envId:"synthetic",functionName:"synthetic",providerPreview:true,transportProfile:"web_function"};</script><script src="/synthetic-sdk.js"></script><script src="/browser-local/tencent-cloudbase-adapter.js"></script><script src="/browser-local/entry.mjs" type="module"></script>'));
      res.setHeader('content-type',rel.endsWith('.css')?'text/css':rel.endsWith('.webp')?'image/webp':/\.(js|mjs)$/u.test(rel)?'text/javascript':'text/html');res.end(data);
    }catch{res.writeHead(404);res.end('Not found');}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`,browser=await chromium.launch({executablePath:chrome,headless:true}),context=await browser.newContext({viewport:{width:1251,height:900}});
  t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  await context.addInitScript(value=>{window.syntheticAccount=value?'a':null;},signedIn);
  const page=await context.newPage();page.setDefaultTimeout(5000);
  await page.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.origin!==origin){state.external.push(url.origin);await route.abort();return;}
    if(url.pathname==='/synthetic-sdk.js'){
      if(missingSdk){await route.abort();return;}
      await route.fulfill({contentType:'text/javascript',body:`window.cloudbase={init:()=>({auth:()=>({
        getLoginState:async()=>window.syntheticAccount?{user:{uid:window.syntheticAccount}}:null,
        getAccessToken:async()=>({accessToken:'synthetic-local-account-'+window.syntheticAccount}),
        getVerification:async({email})=>{await window.syntheticVerificationDelay;return {verification_id:'synthetic',is_user:email!=='new@example.invalid'};},
        signInWithEmail:async()=>{window.syntheticAccount='a';},
        verify:async({verification_code})=>{if(verification_code!=='654321')throw Error('INVALID_CODE');return {verification_token:'synthetic-verified'};},
        signUp:async({verification_token,email})=>{if(verification_token!=='synthetic-verified'||email!=='new@example.invalid')throw Error('UNVERIFIED');window.syntheticAccount='b';},
        signOut:async()=>{window.syntheticAccount=null;}
      })})};`});return;
    }
    if(url.pathname==='/api/session'){
      const account=await page.evaluate(()=>window.syntheticAccount);
      await route.fulfill(state.sessionFault?{status:503,json:{ok:false,error:'SYNTHETIC_OFFLINE'}}:{json:{ok:true,authenticated:true,subject_hash:(account==='b'?'b':'a').repeat(64),mode:'cloudbase_email',csrf_token:'synthetic-csrf',real_ai_enabled:true,ai_execution_mode:'byok',access_allowed:true,available_providers:['deepseek'],feedback_available:feedbackAvailable}});return;
    }
    if(url.pathname==='/api/authorize'){state.authorizeCalls++;state.authorizeBodies.push(request.postDataJSON());await route.fulfill({json:{ok:true,authorization_id:'synthetic_authorization_001',expires_at:Date.now()+60000}});return;}
    if(url.pathname==='/api/provider'){state.providerCalls++;await route.fulfill(writerFault==='unknown'?{status:504,json:{ok:false,error:'PROVIDER_TIMEOUT'}}:{status:429,json:{ok:false,error:'PROVIDER_HTTP_429'}});return;}
    if(url.pathname==='/api/feedback'){
      const body=request.postDataJSON();state.feedbackCalls.push({body,csrf:request.headers()['x-dramago-csrf']});
      if(feedbackFault==='unknown'){await route.abort('failed');return;}
      if(feedbackFault==='delivery'){await route.fulfill({status:502,json:{ok:false,error:'FEEDBACK_DELIVERY_FAILED'}});return;}
      await route.fulfill({json:{ok:true,status:'accepted',request_id:body.request_id,reference_id:'FB-1234567890ABCDEF12',deduplicated:false}});return;
    }
    if(url.pathname==='/api/logout'){await route.fulfill({json:{ok:true}});return;}
    await route.continue();
  });
  await page.goto(origin);await page.locator('#ideaInput').waitFor();return{page,state,origin};
}
async function seed(page){return page.evaluate(async()=>{
  const api=window.DramaGoBrowser.request,w=await api('/api/works',{method:'POST',body:JSON.stringify({title:'合成工作'})});
  const v=await api('/api/versions/save',{method:'POST',body:JSON.stringify({work_id:w.work_id,title:'合成工作',content:'你收到朋友的来信，决定明天去车站见面。',source_version_id:null})});
  await api('/api/local/authoring-state',{method:'POST',body:JSON.stringify({work_id:w.work_id,operation:'CONTINUE',selected_at:new Date().toISOString()})});return{id:w.work_id,version:v.version.id};
});}
async function login(page){
  await page.getByRole('heading',{name:'邮箱验证码登录',exact:true}).waitFor();
  await page.getByRole('textbox',{name:'邮箱',exact:true}).fill('synthetic@example.invalid');await page.getByRole('button',{name:'发送验证码',exact:true}).click();
  await page.getByRole('textbox',{name:'六位验证码',exact:true}).fill('123456');await page.getByRole('button',{name:'验证并登录',exact:true}).click();
  await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated&&!document.querySelector('.auth-modal'));
}

test('cloud deployment remains locked with an actionable error when its SDK is missing',{skip:!chrome},async t=>{
  const{page,state}=await fixture(t,{missingSdk:true});
  const result=await page.evaluate(async()=>{let error;try{await window.DramaGoBrowser.request('/api/works',{method:'POST',body:JSON.stringify({title:'不得匿名落盘'})});}catch(e){error=e.code;}return{error,account:window.DramaGoBrowser.accountState()};});
  assert.equal(result.account.privateStorage,true);assert.match(result.error,/ACCOUNT_COMPONENT_UNAVAILABLE|ACCOUNT_STORAGE_LOCKED/u);
  assert.match(await page.locator('body').innerText(),/登录组件|账号组件/u);assert.equal(state.providerCalls,0);assert.deepEqual(state.external,[]);
});

test('an unbound first-login idea survives login and no AI authorization resumes automatically',{skip:!chrome},async t=>{
  const{page,state}=await fixture(t,{signedIn:false});const idea='首次登录前写下的合成灵感必须保留';
  await page.locator('#ideaInput').fill(idea);await page.locator('[data-action="generate"]').click();await login(page);await page.locator('#ideaInput').waitFor();
  assert.equal(await page.locator('#ideaInput').inputValue(),idea);assert.equal(state.authorizeCalls,0);assert.equal(state.providerCalls,0);
  assert.match(await page.locator('body').innerText(),/临时.*Key|填写.*Key/u);
});

test('mobile case selection keeps the author’s words through first-time registration', {skip:!chrome}, async t => {
  const {page,state,origin}=await fixture(t,{signedIn:false});
  await page.setViewportSize({width:320,height:640});
  await page.goto(origin+'/#goodCases');
  await page.waitForFunction(()=>{const box=document.querySelector('#goodCases')?.getBoundingClientRect();return box&&box.top>=0&&box.top<=100;});
  const idea=page.locator('#ideaInput');
  const original='保留这句自己的开场。';
  await idea.fill(original);
  const films=[
    {title:'签字的人',line:'章先放着。这套字，得她签。',setting:'老印厂'},
    {title:'一双拖鞋',line:'鞋柜第二层。你那双还在。',setting:'母亲家玄关'},
    {title:'末班广播',line:'昨晚来领的人，也是这么说的。',setting:'末班车站台'}
  ];
  await page.getByRole('heading',{name:'签字的人',level:1,exact:true}).waitFor();
  await page.getByRole('button',{name:'下一部短剧'}).click();
  await page.getByRole('heading',{name:'一双拖鞋',level:1,exact:true}).waitFor();
  await page.getByRole('button',{name:'试读第一场',exact:true}).click();
  const featuredReader=page.getByRole('dialog',{name:'一双拖鞋',exact:true});
  await featuredReader.getByRole('button',{name:'关闭剧本试读'}).click();
  await page.getByRole('button',{name:'从这场续写',exact:true}).click();
  let kept=await idea.inputValue();
  assert.ok(kept.startsWith(original)&&kept.includes(films[1].line)&&kept.includes(films[1].setting));
  assert.ok(!kept.includes(films[0].title)&&!kept.includes(films[2].title));
  for(const film of films){
    const opener=page.getByRole('button',{name:'试读《'+film.title+'》',exact:true});
    await opener.click();
    const reader=page.getByRole('dialog',{name:film.title,exact:true});
    await reader.getByRole('heading',{name:film.title,exact:true}).waitFor();
    await reader.getByText(film.line,{exact:true}).waitFor();
    if(film===films[0]){
      await page.keyboard.press('Escape');
      await reader.waitFor({state:'hidden'});
      assert.ok(await opener.evaluate(button=>document.activeElement===button));
      await opener.click();
    }
    await reader.getByRole('button',{name:'带入写作台',exact:true}).click();
    await reader.waitFor({state:'hidden'});
    const current=await idea.inputValue();
    if(film.title==='一双拖鞋'){
      assert.equal(current,kept);
    }else{
      assert.ok(current.startsWith(kept));
      const added=current.slice(kept.length);
      assert.ok(added.includes(film.title)&&added.includes(film.line)&&added.includes(film.setting));
    }
    kept=current;
  }
  await page.getByRole('button',{name:'从这场续写',exact:true}).click();
  assert.equal(await idea.inputValue(),kept);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.getByRole('button',{name:'登录 / 注册'}).click();
  await page.evaluate(()=>{window.syntheticVerificationDelay=new Promise(resolve=>{window.releaseSyntheticVerification=resolve;});});
  await page.getByLabel('邮箱',{exact:true}).fill('new@example.invalid');
  await page.getByLabel('邮箱',{exact:true}).press('Enter');
  await page.getByRole('button',{name:'取消',exact:true}).click();
  await page.getByRole('button',{name:'登录 / 注册'}).click();
  await page.evaluate(()=>window.releaseSyntheticVerification());
  await page.getByRole('heading',{name:'验证邮箱并注册'}).waitFor();
  const code=page.getByLabel('六位验证码',{exact:true});
  await code.fill('111111');await code.press('Enter');
  await page.getByText('验证未通过，请核对最新验证码后重试。').waitFor();
  assert.equal(await page.evaluate(()=>window.DramaGoBrowser.accountState().authenticated),false);
  await code.fill('654321');await page.getByRole('button',{name:'注册并进入工作台'}).click();
  await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated&&!document.querySelector('.auth-modal'));
  assert.equal(await idea.inputValue(),kept);
  assert.equal(state.authorizeCalls,0);assert.equal(state.providerCalls,0);
});

test('a temporary session503 retains the known account and editable local work while showing degraded connectivity',{skip:!chrome},async t=>{
  const{page,state,origin}=await fixture(t),w=await seed(page);await page.goto(origin+'/?work_id='+w.id);await page.locator('#bodyEditor').waitFor();
  await page.locator('#bodyEditor').fill('连接故障前的合成本地草稿');state.sessionFault=true;
  await page.locator('.navigation-rail [data-action="open-settings"]').click();await page.getByRole('heading',{name:'设置与作品备份',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.DramaGoBrowser.accountState().authenticated),true);
  assert.equal(await page.locator('#bodyEditor').inputValue(),'连接故障前的合成本地草稿');assert.match(await page.getByRole('dialog').innerText(),/连接暂时中断|网络暂时|暂时无法连接/u);
  assert.equal(state.providerCalls,0);
});

test('a first account binding after session connectivity recovers preserves an unbound homepage idea',{skip:!chrome},async t=>{
  const{page,state}=await fixture(t,{sessionFaultOnLoad:true});const idea='首次会话网络恢复前的合成灵感';await page.locator('#ideaInput').fill(idea);state.sessionFault=false;
  await page.locator('[data-action="login-private"]').click();await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated);await page.locator('#ideaInput').waitFor();
  assert.equal(await page.locator('#ideaInput').inputValue(),idea);assert.equal(state.providerCalls,0);assert.equal(state.authorizeCalls,0);
});

test('a different SDK identity with a failed session lookup cannot retain the previous account workspace',{skip:!chrome},async t=>{
  const{page,state,origin}=await fixture(t),w=await seed(page);await page.goto(origin+'/?work_id='+w.id);await page.locator('#bodyEditor').waitFor();
  await page.evaluate(()=>{window.syntheticAccount='b';});state.sessionFault=true;await page.locator('.navigation-rail [data-action="open-settings"]').click();await page.getByRole('heading',{name:'设置与作品备份',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.DramaGoBrowser.accountState().authenticated),false);assert.equal(await page.locator('#bodyEditor').count(),0);assert.equal(state.providerCalls,0);
});

test('the final writer-failure recovery action returns to the preserved source and instruction without another model call',{skip:!chrome},async t=>{
  const{page,state,origin}=await fixture(t),w=await seed(page);await page.goto(origin+'/?work_id='+w.id);await page.locator('#bodyEditor').waitFor();
  await page.locator('.navigation-rail [data-action="open-settings"]').click();await page.getByLabel('DeepSeek 官方 API 临时 API Key',{exact:true}).fill('synthetic-only-no-real-key');await page.getByRole('button',{name:'保存设置',exact:true}).click();
  const instruction='保留这条失败任务的合成续写要求';await page.locator('#composerInput').fill(instruction);await page.locator('[data-action="generate"]').click();await page.getByRole('button',{name:'确认并继续',exact:true}).click();
  await page.locator('.composer-error').waitFor();await page.locator('[data-action="request-generation-retry"]').click();await page.locator('[data-action="confirm-generation-retry"]').click();
  assert.equal(await page.locator('#composerInput').inputValue(),instruction);assert.equal(await page.locator('.composer-error').count(),0);
  assert.equal(state.authorizeCalls,1);assert.equal(state.providerCalls,1);assert.ok(!await page.locator('#toast').innerText().then(x=>x.includes('请保留原候选')));
  assert.match(state.authorizeBodies[0].request_id,/^[a-f0-9-]{36}$/u);
  await page.locator('[data-action="generate"]').click();await page.getByRole('button',{name:'确认并继续',exact:true}).waitFor();
  assert.equal(state.providerCalls,1);await page.getByRole('button',{name:'确认并继续',exact:true}).click();await page.locator('.composer-error').waitFor();
  assert.equal(state.providerCalls,2);assert.equal(state.authorizeBodies.length,2);assert.notEqual(state.authorizeBodies[0].request_id,state.authorizeBodies[1].request_id);
});

test('dirty legacy revision values cannot inject attributes into either recycle confirmation or restore controls',{skip:!chrome},async t=>{
  const{page}=await fixture(t);const malicious='3" data-revision-injected="yes';
  const id=await page.evaluate(async revision=>{const s=await import('/browser-local/store.mjs'),w=await s.newWork('属性编码合成作品'),db=await s.openStore();await new Promise((resolve,reject)=>{const tx=db.transaction('works','readwrite');tx.objectStore('works').put({...w,revision});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});return w.id;},malicious);
  await page.locator('[data-action="open-work-switcher"]').first().click();await page.locator(`[data-action="request-trash-work"][data-recycle-work-id="${id}"]`).click();
  const confirm=page.locator('[data-action="confirm-trash-work"]');assert.equal(await confirm.getAttribute('data-revision-injected'),null);assert.equal(await confirm.getAttribute('data-work-revision'),malicious);
  await page.keyboard.press('Escape');await page.keyboard.press('Escape');
  await page.evaluate(async id=>{const s=await import('/browser-local/store.mjs'),w=await s.readWork(id),db=await s.openStore();await new Promise((resolve,reject)=>{const tx=db.transaction('works','readwrite');tx.objectStore('works').put({...w,deleted_at:new Date().toISOString()});tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);});},id);
  await page.locator('[data-action="open-recycle-bin"]').first().click();const restore=page.locator('[data-action="restore-work"]');assert.equal(await restore.getAttribute('data-revision-injected'),null);assert.equal(await restore.getAttribute('data-work-revision'),malicious);
});

test('feedback sends only author-entered fields with a UUID and same-origin CSRF, then reports provider acceptance',{skip:!chrome},async t=>{
  const{page,state}=await fixture(t);await page.locator('[data-action="open-feedback"]').first().click();
  await page.locator('#feedbackCategory').selectOption('suggestion');await page.locator('#feedbackMessage').fill('仅发送这段用户主动填写的合成意见');await page.locator('#feedbackReplyEmail').fill('reply@example.invalid');
  await page.locator('#submitFeedback').click();await page.getByText(/邮件服务已接收/u).waitFor();
  assert.match(await page.getByRole('dialog').innerText(),/FB-1234567890ABCDEF12/u);
  assert.equal(state.feedbackCalls.length,1);const{body,csrf}=state.feedbackCalls[0];assert.equal(csrf,'synthetic-csrf');
  assert.deepEqual(Object.keys(body).sort(),['category','message','reply_email','request_id']);assert.equal(body.category,'suggestion');assert.equal(body.reply_email,'reply@example.invalid');assert.match(body.request_id,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u);
  assert.equal(state.providerCalls,0);assert.deepEqual(state.external,[]);
});

test('old malformed memory evidence bounds are encoded as attribute values rather than new markup',{skip:!chrome},async t=>{
  const{page,origin}=await fixture(t);const malicious='5" data-evidence-injected="yes';
  const id=await page.evaluate(async end=>{const s=await import('/browser-local/store.mjs'),d=await import('/browser-local/domain.mjs'),core=await import('/worker/core.mjs'),w=await s.newWork('旧记忆属性合成样本'),content='你收到了信。';
    const v=(await d.saveVersion(w.id,{title:w.title,content,source_version_id:null})).version;
    const memory=core.normalizeStoryMemory({events:[{event:'你收到了信',truth_status:'objective',certainty:'confirmed',evidence:[{quote:content,start:0,end:content.length}]}]},{content,versionId:v.id});
    memory.events[0].evidence[0].end=end;await s.changeWork(w.id,x=>{x.memories[v.id]={content_hash:v.content_hash,memory};return x;});return w.id;
  },malicious);
  await page.goto(origin+'/?work_id='+id);await page.locator('#bodyEditor').waitFor();await page.locator('.document-tabs [data-action="show-overview"]').click();
  const evidence=page.locator('[data-evidence-version]').first();await evidence.waitFor();assert.equal(await evidence.getAttribute('data-evidence-injected'),null);assert.equal(await evidence.getAttribute('data-evidence-end'),malicious);
});

test('feedback unavailable and unknown states preserve input and never automatically send again',{skip:!chrome},async t=>{
  const unavailable=await fixture(t,{feedbackAvailable:false});await unavailable.page.locator('[data-action="open-feedback"]').first().click();
  assert.equal(await unavailable.page.locator('#submitFeedback').isDisabled(),true);assert.match(await unavailable.page.getByRole('dialog').innerText(),/尚未配置|暂未开通/u);assert.equal(unavailable.state.feedbackCalls.length,0);
  const unknown=await fixture(t,{feedbackFault:'unknown'});await unknown.page.locator('[data-action="open-feedback"]').first().click();await unknown.page.locator('#feedbackMessage').fill('网络结果未知时保留合成反馈');await unknown.page.locator('#submitFeedback').click();
  await unknown.page.getByText(/结果.*未知|结果.*无法确认/u).waitFor();assert.equal(await unknown.page.locator('#feedbackMessage').inputValue(),'网络结果未知时保留合成反馈');assert.equal(unknown.state.feedbackCalls.length,1);
  await unknown.page.keyboard.press('Escape');await unknown.page.locator('[data-action="open-feedback"]').first().click();assert.equal(await unknown.page.locator('#feedbackMessage').inputValue(),'网络结果未知时保留合成反馈');assert.equal(unknown.state.feedbackCalls.length,1);
  await unknown.page.locator('#submitFeedback').click();await unknown.page.getByText(/结果.*未知|结果.*无法确认/u).waitFor();assert.equal(unknown.state.feedbackCalls.length,2);assert.equal(unknown.state.feedbackCalls[0].body.request_id,unknown.state.feedbackCalls[1].body.request_id);
});

test('known feedback non-delivery keeps text and allocates another UUID only after the user explicitly sends again',{skip:!chrome},async t=>{
  const{page,state}=await fixture(t,{feedbackFault:'delivery'});await page.locator('[data-action="open-feedback"]').first().click();await page.locator('#feedbackMessage').fill('已知没有送出的合成反馈');await page.locator('#submitFeedback').click();
  await page.getByText(/明确未接收/u).waitFor();assert.equal(state.feedbackCalls.length,1);assert.equal(await page.locator('#feedbackMessage').inputValue(),'已知没有送出的合成反馈');
  await page.locator('#submitFeedback').click();await page.getByText(/明确未接收/u).waitFor();assert.equal(state.feedbackCalls.length,2);assert.notEqual(state.feedbackCalls[0].body.request_id,state.feedbackCalls[1].body.request_id);
});

test('a feedback draft is cleared on account change and is never copied into shared web storage',{skip:!chrome},async t=>{
  const{page}=await fixture(t);await page.locator('[data-action="open-feedback"]').first().click();await page.locator('#feedbackMessage').fill('A_PRIVATE_FEEDBACK_SENTINEL');
  assert.equal(await page.evaluate(()=>JSON.stringify({...localStorage,...sessionStorage}).includes('A_PRIVATE_FEEDBACK_SENTINEL')),false);
  await page.evaluate(()=>{window.syntheticAccount='b';window.dispatchEvent(new CustomEvent('dramago:auth-changed',{detail:{type:'login'}}));});
  await page.waitForFunction(()=>!document.querySelector('#modalLayer:not([hidden])'));
  await page.locator('[data-action="open-feedback"]').first().click();assert.equal(await page.locator('#feedbackMessage').inputValue(),'');
});

test('mobile preparation and feedback controls stay visible and readable at390pixels',{skip:!chrome},async t=>{
  const{page}=await fixture(t);await page.setViewportSize({width:390,height:844});await page.reload();await page.locator('#ideaInput').waitFor();
  await page.screenshot({path:path.join(os.tmpdir(),'dramago-readiness-home-mobile.png'),fullPage:true});
  const feedback=page.locator('.header-actions [data-action="open-feedback"]');assert.equal(await feedback.isVisible(),true);await feedback.click();
  await page.locator('#feedbackMessage').fill('手机上填写的合成意见');await page.locator('#feedbackMessage').blur();await page.locator('#submitFeedback').scrollIntoViewIfNeeded();
  const geometry=await page.evaluate(()=>({width:innerWidth,document:document.documentElement.scrollWidth,
    inputs:[...document.querySelectorAll('.feedback-form input,.feedback-form select,.feedback-form textarea')].map(e=>({left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right,font:parseFloat(getComputedStyle(e).fontSize)})),
    button:(()=>{const e=document.querySelector('#submitFeedback'),r=e.getBoundingClientRect(),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return!!hit&&(hit===e||e.contains(hit));})(),
    buttonAboveFooter:document.querySelector('#submitFeedback').getBoundingClientRect().bottom<=document.querySelector('#modalLayer .modal-actions').getBoundingClientRect().top}));
  assert.ok(geometry.document<=geometry.width);for(const e of geometry.inputs){assert.ok(e.left>=0&&e.right<=390);assert.ok(e.font>=14);}assert.ok(geometry.button);assert.ok(geometry.buttonAboveFooter,'the entire submit button must remain above the dialog footer');
  await page.screenshot({path:path.join(os.tmpdir(),'dramago-readiness-feedback-mobile.png')});
});
