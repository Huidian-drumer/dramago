import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile,mkdir,writeFile,readdir,unlink} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright-core';
import {renderVerificationPage} from '../experiments/tencent-web-function/verification-page.mjs';
import {storyImagePaths} from '../experiments/tencent-web-function/story-images.mjs';

// Loopback-only visual audit. Authentication and model transport are synthetic.
// Product modules, IndexedDB writes, version validation and UI entry points are real.
const root=path.resolve(import.meta.dirname,'..');
const outputOption=process.argv.find(value=>value.startsWith('--output='))?.slice('--output='.length);
const output=path.resolve(root,outputOption||'reports/tencent-v14/ui-workflow-audit-20261111');
assert(output.startsWith(path.join(root,'reports')+path.sep),'Audit output must stay inside this repository reports directory.');
const verificationOnly=process.argv.includes('--verification-only');
const onlyStep=process.argv.find(value=>value.startsWith('--only-step='))?.slice('--only-step='.length);
await mkdir(output,{recursive:true});
if(!verificationOnly)for(const file of await readdir(output))if(/^\d+-(desktop|mobile)-[a-z-]+\.png$/u.test(file))await unlink(path.join(output,file));
const sdk=`window.__uiAuditAuth={signedIn:true,...window.__uiAuditAuth};window.cloudbase={init:()=>({auth:()=>({
  getLoginState:async()=>window.__uiAuditAuth.signedIn?{user:{uid:'audit-user'}}:null,
  getAccessToken:async()=>({accessToken:'synthetic-local-audit-token-only'}),
  getVerification:async()=>({verification_id:'synthetic-verification',is_user:true}),
  signInWithEmail:async()=>{window.__uiAuditAuth.signedIn=true;},
  verify:async()=>({verification_token:'synthetic-verification-only'}),
  signUp:async()=>{window.__uiAuditAuth.signedIn=true;},
  signOut:async()=>{window.__uiAuditAuth.signedIn=false;}
})})};`;
const server=createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,'http://127.0.0.1');
    let file,type;
    if(url.pathname==='/'){
      let html=await readFile(path.join(root,'web/index.html'),'utf8');
      html=html.replace('<script src="/workbench.js" type="module"></script>',
        '<script>window.__DRAMAGO_TENCENT_CONFIG__={envId:"audit-local",functionName:"audit",transportProfile:"web_function",providerPreview:true};</script>'+
        '<script src="/audit-sdk.js"></script><script src="/browser-local/tencent-cloudbase-adapter.js"></script>'+
        '<script src="/browser-local/entry.mjs" type="module"></script>');
      res.writeHead(200,{'content-type':'text/html;charset=utf-8'});res.end(html);return;
    }
    if(url.pathname==='/audit-sdk.js'){res.writeHead(200,{'content-type':'text/javascript;charset=utf-8'});res.end(sdk);return;}
    if(url.pathname.startsWith('/audit-verification/')){
      const phase=url.pathname.split('/').at(-1);
      const options={phase,calls:phase==='complete'?6:phase==='error'?3:0,
        errorCode:phase==='error'?'PROVIDER_HTTP_429':'',refreshSeconds:0,
        operations:phase==='complete'?[{name:'扩写',state:'passed'},{name:'改写',state:'passed'},{name:'续写',state:'passed'}]:
          phase==='error'?[{name:'扩写',state:'passed'},{name:'改写',state:'error',code:'PROVIDER_HTTP_429'},{name:'续写',state:'skipped'}]:[]};
      res.writeHead(200,{'content-type':'text/html;charset=utf-8'});res.end(renderVerificationPage(options));return;
    }
    if(url.pathname==='/audit-desktop/error.html')file='desktop/error.html';
    else if(url.pathname==='/audit-desktop/error.css')file='desktop/error.css';
    else if(url.pathname==='/workbench.css')file='web/styles.css';
    else if(storyImagePaths.includes(url.pathname.slice(1)))file=url.pathname.slice(1);
    else if(url.pathname==='/workbench.js')file='web/app.js';
    else if(/^\/(?:browser-local|worker)\/[a-z-]+\.(?:mjs|js)$/u.test(url.pathname))file=url.pathname.slice(1);
    if(!file){res.writeHead(404);res.end();return;}
    type=file.endsWith('.html')?'text/html;charset=utf-8':file.endsWith('.css')?'text/css;charset=utf-8':file.endsWith('.webp')?'image/webp':'text/javascript;charset=utf-8';
    res.writeHead(200,{'content-type':type,'cache-control':'no-store'});
    res.end(await readFile(path.join(root,file)));
  }catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+server.address().port;
const source='深夜，车站候车室。\n\n阿黎低声说：“这张票是明天的。”\n\n他把车票放回口袋，走向检票口。';
const selected='阿黎低声说：“这张票是明天的。”';
const segment='阿黎压低声音，把车票举到灯下，又仔细核对了一遍日期。';
const pass={findings:[],blocking_conflicts:[],warnings:[],required_outcomes_met:true,operation_completed:true,
  preserve_status:{hard_met:true,soft_met:true},promise_payoff_status:{met:true},negative_constraint_status:{met:true},
  candidate_internal_consistency:{consistent:true},candidate_story_memory:{}};
let index={schema:'dramago-ui-workflow-audit-v1',real_model_requests:0,mocked_model_requests:0,
  mocked_model_requests_scope:'HTTP transport mocks; fixture callback responses are not included',
  started_at:new Date().toISOString(),screens:[],checks:[],limitations:[
    '腾讯邮箱发送、真实鉴权、计费模型均以本地替身替代。',
    '作品回收仅使用软删除；测试会核对恢复前后正文、草稿、审核、记忆与历史保留，不执行永久删除。',
    'Windows 启动失败页只做静态呈现检查，未模拟真实启动故障。',
    '手机使用浏览器视口模拟，实际系统软键盘、邮件客户端和文件选择器外观未覆盖。'
  ]};
if(verificationOnly)index=JSON.parse(await readFile(path.join(output,'index.json'),'utf8'));
let browser;
let serial=0;
const failed=[];
let activePage=null;
const verificationChecks=[];

async function screenshot(page,name,viewport,description){
  const previous=verificationOnly?index.screens.find(screen=>screen.name===name&&screen.viewport===viewport):null;
  const file=previous?.file||String(++serial).padStart(2,'0')+'-'+viewport+'-'+name+'.png';
  const overlayVisible=await page.locator('[role="dialog"]:visible,.side-sheet:visible').count()>0;
  await page.screenshot({path:path.join(output,file),fullPage:!overlayVisible,animations:'disabled'});
  const geometry=await page.evaluate(()=>{
    const overlay=[...document.querySelectorAll('[role="dialog"],.side-sheet')].find(e=>e.getBoundingClientRect().width&&!e.closest('[hidden]'));
    const rect=overlay?.getBoundingClientRect();
    const outside=[...document.querySelectorAll('button,input,select,textarea')].filter(e=>{
      const r=e.getBoundingClientRect(),style=getComputedStyle(e);
      return r.width&&r.height&&style.visibility!=='hidden'&&!e.closest('[hidden]')&&(r.left< -2||r.right>innerWidth+2);
    }).map(e=>(e.getAttribute('aria-label')||e.textContent||e.id).trim().slice(0,80));
    const critical=[...(overlay?overlay.querySelectorAll('.modal-actions button'):document.querySelectorAll('.review-actions button.primary-button,.composer .send-button'))].filter(element=>
      element.getClientRects().length&&!element.disabled).map(element=>{
        const r=element.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;
        const hit=x>=0&&x<innerWidth&&y>=0&&y<innerHeight?document.elementFromPoint(x,y):null;
        return{action:element.dataset.action,text:element.textContent.trim(),top:r.top,bottom:r.bottom,
          clickableAtCenter:Boolean(hit&&(hit===element||element.contains(hit))),hit:hit?.getAttribute('data-action')||hit?.tagName||null};
      });
    return{viewportWidth:innerWidth,documentWidth:document.documentElement.scrollWidth,
      horizontalOverflow:document.documentElement.scrollWidth>innerWidth+2,controlsOutsideViewport:outside,
      critical,overlay:rect?{top:rect.top,bottom:rect.bottom,left:rect.left,right:rect.right}:null};
  });
  const result={name,viewport,description,file,...geometry};
  if(previous)Object.assign(previous,result);else index.screens.push(result);
  assert(geometry.critical.every(control=>control.clickableAtCenter),name+' 的主操作按钮应可在可见区域点击');
}

async function step(name,fn){
  if(onlyStep&&!name.includes(onlyStep))return;
  try{await fn();index.checks.push({name,status:'PASS'});}
  catch(error){
    const item={name,status:'FAIL',error:error.message.slice(0,700),stack:error.stack?.slice(-1400)};index.checks.push(item);failed.push(item);
    item.uiState=await activePage?.evaluate(()=>({view:document.body.dataset.view,dialog:document.querySelector('#modalLayer')?.textContent,body:document.body.innerText.slice(-1600),account:window.DramaGoBrowser?.accountState?.()})).catch(()=>null);
    console.error(name+' '+error.message.split('\n')[0]);
    await activePage?.keyboard.press('Escape').catch(()=>{});
  }
}

async function makePage(viewport){
  const context=await browser.newContext({viewport,locale:'zh-CN',acceptDownloads:true});
  const page=await context.newPage();
  page.setDefaultTimeout(10000);
  let transport='pass';
  let calls=0;
  let releaseTransport=null;
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin){await route.abort();return;}
    if(!url.pathname.startsWith('/api/')){await route.continue();return;}
    if(url.pathname==='/api/session'){
      await route.fulfill({json:{ok:true,authenticated:true,subject_hash:'a'.repeat(64),mode:'cloudbase_email',access_allowed:true,
        real_ai_enabled:false,ai_execution_mode:'preview_mock',csrf_token:'synthetic-csrf-audit-only'}});return;
    }
    if(url.pathname==='/api/logout'){await route.fulfill({json:{ok:true,logged_out:true}});return;}
    if(url.pathname==='/api/fingerprint'){await route.fulfill({json:{ok:true,subject_hash:'synthetic-subject'}});return;}
    if(url.pathname==='/api/authorize'){
      await route.fulfill({json:{ok:true,authorization_id:'authorization_audit_'+Date.now(),expires_at:Date.now()+60000}});return;
    }
    if(url.pathname==='/api/provider'){
      const body=route.request().postDataJSON();
      calls++;index.mocked_model_requests++;
      if(transport==='slow')await new Promise(resolve=>{releaseTransport=resolve;});
      if(transport==='writer-error'&&body.role==='writer'){
        await route.fulfill({status:429,json:{ok:false,error:'PROVIDER_HTTP_429'}});return;
      }
      if(transport==='writer-timeout'&&body.role==='writer'){
        await route.fulfill({status:504,json:{ok:false,error:'PROVIDER_TIMEOUT'}});return;
      }
      if(transport==='validator-error'&&body.role==='validator'){
        await route.fulfill({status:503,json:{ok:false,error:'PROVIDER_HTTP_503'}});return;
      }
      if(transport==='validator-timeout'&&body.role==='validator'){
        await route.fulfill({status:504,json:{ok:false,error:'PROVIDER_TIMEOUT'}});return;
      }
      const value=body.role==='validator'?(transport==='blocked'?{...pass,required_outcomes_met:false}:pass)
        :{title:'午夜车站',output_kind:body.brief.operation==='CREATE'?'full':body.brief.operation==='CONTINUE'?'continuation':'segment',content:segment};
      await route.fulfill({json:{ok:true,content:JSON.stringify(value),controlled:true,usage:{prompt_tokens:10,completion_tokens:10}}});return;
    }
    await route.fulfill({status:404,json:{ok:false,error:'AUDIT_ROUTE_NOT_MOCKED'}});
  });
  await page.goto(origin);await page.locator('#ideaInput').waitFor();
  return{context,page,setTransport:value=>{transport=value;},release:()=>{releaseTransport?.();releaseTransport=null;},calls:()=>calls,errors};
}

async function seed(page,operation='CONTINUE',title='午夜车站'){
  return page.evaluate(async({source,operation,title})=>{
    const api=window.DramaGoBrowser.request;
    const work=await api('/api/works',{method:'POST',body:JSON.stringify({title})});
    const v=await api('/api/versions/save',{method:'POST',body:JSON.stringify({work_id:work.work_id,title,content:source,source_version_id:null})});
    await api('/api/local/authoring-state',{method:'POST',body:JSON.stringify({work_id:work.work_id,operation,selected_at:new Date().toISOString()})});
    return{id:work.work_id,version:v.version.id};
  },{source,operation,title});
}
async function openWork(page,work){await page.goto(origin+'/?work_id='+work.id);await page.locator('#bodyEditor').waitFor();}
async function expandComposer(page){const b=page.getByRole('button',{name:'展开创作',exact:true});if(await b.isVisible())await b.click();}
async function closeOverlays(page){await page.keyboard.press('Escape');}
async function trigger(page,{cancel=false}={}){
  await expandComposer(page);
  await page.locator('#composerInput').fill('用简洁对白完成当前操作。');
  await page.getByRole('button',{name:'提交生成',exact:true}).click();
  await page.getByRole('dialog').waitFor();
  if(cancel)await page.getByRole('button',{name:'取消',exact:true}).click();
}
async function confirm(page){await page.getByRole('button',{name:'确认并继续',exact:true}).click();}
async function seedCandidate(page,state){
  const work=await seed(page,'CONTINUE','验收状态 · '+state);
  await page.evaluate(async({work,source,segment,pass,state})=>{
    const {createService}=await import('/browser-local/service.mjs');
    const {sha256}=await import('/worker/core.mjs');
    const service=createService({confirm:async()=>({authorization_id:'authorization_fixture_123456'}),call:async body=>{
      if(body.role==='validator'&&state==='unavailable')throw Object.assign(Error('模拟审核服务繁忙'),{code:'PROVIDER_HTTP_503'});
      if(body.role==='validator'&&state==='timeout')throw Object.assign(Error('模拟审核结果未知'),{code:'PROVIDER_TIMEOUT'});
      const value=body.role==='validator'?(state==='blocked'?{...pass,required_outcomes_met:false}:pass):
        {title:'午夜车站',output_kind:'continuation',content:segment};
      return{content:JSON.stringify(value),controlled:true,usage:{prompt_tokens:10,completion_tokens:10}};
    }});
    const brief={operation:'CONTINUE',source_version_id:work.version,target_scope:{type:'next_segment'},
      user_instruction:'继续写一个新的场景。',output_preferences:{target_length:120}};
    const t=await service.request('/api/generate',{method:'POST',body:JSON.stringify({work_id:work.id,brief,context:'',source_hash:await sha256('验收状态 · '+state+'\n'+source)})});
    await service.request('/api/tasks/'+t.task.id+'/write',{method:'POST',body:'{}'});
    if(state!=='pending')await service.request('/api/tasks/'+t.task.id+'/validate',{method:'POST',body:'{}'}).catch(()=>{});
  },{work,source,segment,pass,state});
  await page.goto(origin+'/?work_id='+work.id);await page.locator('.candidate-document').waitFor();
  return work;
}

try{
  browser=await chromium.launch({channel:'chrome',headless:true});
  if(verificationOnly){
    for(const [label,viewport]of [['desktop',{width:1440,height:1000}],['mobile',{width:390,height:844}]]){
      const context=await browser.newContext({viewport,locale:'zh-CN'});
      const page=await context.newPage();
      await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
      for(const phase of ['key','waiting','running','complete','error','expired']){
        await page.goto(origin+'/audit-verification/'+phase);
        await page.locator('main').waitFor();
        assert.equal(await page.locator('.verification-brand').count(),1);
        assert.equal(await page.locator('.verification-brand').innerText(),'D');
        assert.notEqual(await page.locator('main').evaluate(element=>getComputedStyle(element,'::before').content),'"D"');
        if(phase==='key')assert.equal(await page.locator('input[type="password"]').inputValue(),'');
        await screenshot(page,'verification-'+phase,label,'共享独立验收模板 '+phase);
        verificationChecks.push({viewport:label,phase,status:'PASS',brandCount:1,legacyBrandAbsent:true});
      }
      await context.close();
    }
  }else for(const [label,viewport]of [['desktop',{width:1440,height:1000}],['mobile',{width:390,height:844}]]){
    const env=await makePage(viewport),page=env.page;
    activePage=page;
    await step(label+' 私人作品退出锁定',async()=>{
      await page.evaluate(()=>{window.__uiAuditAuth.signedIn=false;window.dispatchEvent(new CustomEvent('dramago:auth-changed',{detail:{type:'logout'}}));});
      await page.getByRole('button',{name:'登录 / 注册',exact:true}).waitFor();
      await page.getByText('作品按账号独立保存在当前浏览器。',{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>window.DramaGoBrowser.accountState().authenticated),false);
      assert.equal((await page.evaluate(()=>window.DramaGoBrowser.request('/api/local/works'))).works.length,0);
      await screenshot(page,'private-locked',label,'退出后私人作品锁定，正文和历史从界面清除');
      await page.reload();await page.locator('#ideaInput').waitFor();
    });
    await step(label+' 首页',()=>screenshot(page,'home',label,'空白创作首页与模型设置入口'));
    await page.locator('.idea-model-row summary').click();
    await screenshot(page,'home-models',label,'展开写作模型与审核模型');
    await step(label+' 新建校验及取消',async()=>{
      await page.locator('.navigation-rail [data-action="new-work"]').click();
      await screenshot(page,'new-work',label,'新建作品弹窗');
      await page.getByRole('button',{name:'创建空白作品',exact:true}).click();
      await screenshot(page,'new-work-error',label,'作品名为空的错误提示');
      for(let i=0;i<10;i++)await page.keyboard.press('Tab');
      assert(await page.evaluate(()=>document.querySelector('#modalLayer:not([hidden]) [role="dialog"]').contains(document.activeElement)));
      await page.keyboard.press('Escape');
      assert(await page.locator('#ideaInput').isVisible());
      assert(await page.evaluate(()=>document.activeElement.matches('.navigation-rail [data-action="new-work"]')&&!document.querySelector('.app-shell').inert));
    });
    const work=await seed(page);await openWork(page,work);
    await step(label+' 正文及操作选项',async()=>{
      await screenshot(page,'editor',label,'已保存正文与创作助手');
      await expandComposer(page);
      await screenshot(page,'composer',label,'展开创作助手');
      await page.locator('.composer .model-preferences summary').click();
      await screenshot(page,'composer-models',label,'展开模型选项');
    });
    await step(label+' 取消授权零调用',async()=>{
      const before=env.calls();await trigger(page);
      await screenshot(page,'consent',label,'创作请求确认费用与文字发送说明');
      await page.getByRole('button',{name:'取消',exact:true}).click();
      assert.equal(env.calls(),before);
    });
    await step(label+' 真实界面生成与采用',async()=>{
      env.setTransport('slow');await trigger(page);await confirm(page);
      await page.locator('.progress-view').waitFor();
      await screenshot(page,'generating',label,'正在生成与停止入口');
      await page.getByRole('button',{name:'停止生成',exact:true}).click();
      await screenshot(page,'stop-confirm',label,'停止请求的费用与结果说明');
      await page.getByRole('button',{name:'继续生成',exact:true}).click();
      env.setTransport('pass');env.release();
      await page.locator('[data-action="adopt-candidate"]').waitFor();
      await screenshot(page,'candidate-passed',label,'审核通过且尚未采用的候选');
      await page.getByRole('button',{name:'比较改动',exact:true}).click();
      await screenshot(page,'compare-continuation',label,'续写新增片段比较');
      await page.locator('[data-compare-mode="full"]').click();
      await screenshot(page,'compare-full',label,'完整双栏比较');
      await page.locator('[data-action="show-candidate"]').click();
      await page.locator('[data-action="adopt-candidate"]').click();
      await screenshot(page,'adopted',label,'采用成功与当前版本状态');
      await page.locator('.review-actions [data-action="open-checks"]').click();
      await screenshot(page,'checks',label,'内容检查与审核历史');
      await closeOverlays(page);
      await page.locator('.document-tabs [data-action="show-editor"]').click();
      assert.equal(await page.locator('#bodyEditor').inputValue(),source+'\n\n'+segment);
      await page.reload();await page.locator('#bodyEditor').waitFor();
      assert.equal(await page.locator('#bodyEditor').inputValue(),source+'\n\n'+segment);
    });
    await step(label+' 检查面板与历史恢复',async()=>{
      await page.locator('.navigation-rail [data-action="open-history"]').click();
      await screenshot(page,'history',label,'版本历史与只读提示');
      await page.locator('[data-version-id="'+work.version+'"]').click();
      await screenshot(page,'historical-reading',label,'历史版本只读阅读');
      await page.locator('[data-action="request-history-authoring"]').click();
      await screenshot(page,'restore-confirm',label,'恢复历史版本的确认');
      await page.getByRole('button',{name:'继续只读查看',exact:true}).click();
    });
    for(const operation of ['EXPAND','REWRITE'])await step(label+' 选区'+operation+'及采用',async()=>{
      const fixture=await seed(page,operation);await openWork(page,fixture);
      const collapse=page.getByRole('button',{name:'收起创作区',exact:true});
      if(await collapse.isVisible())await collapse.click();
      const start=source.indexOf(selected),end=start+selected.length;
      await page.locator('#bodyEditor').evaluate((el,{start,end})=>{
        el.focus();el.setSelectionRange(start,end);el.dispatchEvent(new Event('select',{bubbles:true}));
      },{start,end});
      await page.locator('[data-selection-action="'+operation+'"]').click();
      await screenshot(page,'selection-'+operation.toLowerCase(),label,'已绑定选区的'+operation+'操作');
      await trigger(page);await confirm(page);
      await page.locator('[data-action="adopt-candidate"]').waitFor();
      await screenshot(page,'candidate-'+operation.toLowerCase(),label,operation+'候选与采用入口');
      await page.locator('[data-action="adopt-candidate"]').click();
      await page.locator('.document-tabs [data-action="show-editor"]').click();
      assert.equal(await page.locator('#bodyEditor').inputValue(),source.slice(0,start)+segment+source.slice(end));
    });
    await step(label+' 故事全貌与完结确认',async()=>{
      await page.locator('.navigation-rail [data-action="show-overview"]').click();
      await page.locator('.overview-canvas').waitFor();
      await screenshot(page,'overview',label,'故事全貌、证据与未来计划');
      const memoryWork=await page.evaluate(async()=>{
        const api=window.DramaGoBrowser.request,{changeWork}=await import('/browser-local/store.mjs'),{normalizeStoryMemory}=await import('/worker/core.mjs');
        const content='暴雨导致封路，阿黎留在车站。旧钥匙是线索。秘密已经彻底解决。';
        const {work}=await api('/api/works',{method:'POST',body:JSON.stringify({title:'有证据的故事主线与伏笔'})});
        const {version}=await api('/api/versions/save',{method:'POST',body:JSON.stringify({work_id:work.id,title:work.title,content,source_version_id:null})});
        const evidence=quote=>[{quote,start:content.indexOf(quote),end:content.indexOf(quote)+quote.length}];
        const common={truth_status:'objective',certainty:'confirmed'};
        const memory=normalizeStoryMemory({events:[{...common,id:'causal-event',event:'阿黎留在车站',causes:['暴雨导致封路'],results:['阿黎留在车站'],sequence:1,evidence:evidence('暴雨导致封路，阿黎留在车站')}],open_threads:[{...common,id:'open-clue',thread:'旧钥匙是线索',status:'open',evidence:evidence('旧钥匙是线索')},{...common,id:'resolved-clue',thread:'秘密已经彻底解决',status:'resolved',evidence:evidence('秘密已经彻底解决')}]},{content,versionId:version.id});
        await changeWork(work.id,x=>{x.memories[version.id]={content_hash:version.content_hash,memory};x.story_plan={foreshadowing:['作者计划：明天回收新的线索']};return x;});
        return{id:work.id,version:version.id};
      });
      await openWork(page,memoryWork);await page.locator('.navigation-rail [data-action="show-overview"]').click();
      await page.locator('.overview-canvas').waitFor();
      assert.match(await page.locator('.overview-canvas').innerText(),/起因：暴雨导致封路/u);
      assert.match(await page.locator('.overview-canvas').innerText(),/已回收 \/ 已解决/u);
      assert.equal(await page.locator('.overview-grid').getByText('作者计划：明天回收新的线索',{exact:true}).count(),0);
      await screenshot(page,'overview-evidence',label,'正式版本的主线因果、待回收与已回收伏笔，作者计划独立保存');
      await page.getByRole('button',{name:'标记作品完结',exact:true}).click();
      await screenshot(page,'complete-confirm',label,'标记作品完结确认');
      await page.getByRole('button',{name:'确认标记完结',exact:true}).click();
      await page.getByRole('button',{name:'重新开启创作',exact:true}).click();
      await screenshot(page,'reopen-confirm',label,'重新开启创作确认');
      await page.getByRole('button',{name:'确认重新开启',exact:true}).click();
    });
    await step(label+' 作品搜索与重命名',async()=>{
      await page.locator('.navigation-rail [data-action="open-work-switcher"]').click();
      await page.locator('#sideSheet').waitFor({state:'visible'});
      await page.waitForFunction(()=>document.querySelector('.side-sheet').contains(document.activeElement));
      assert(await page.evaluate(()=>document.querySelector('.side-sheet').contains(document.activeElement)));
      await screenshot(page,'works',label,'作品列表与搜索');
      await page.locator('#workSearchInput').fill('不存在的作品名称');
      await page.getByText('没有找到作品',{exact:true}).waitFor();
      await screenshot(page,'works-empty-search',label,'搜索无结果');
      await page.locator('#workSearchInput').fill('');
      await page.getByRole('button',{name:'重命名当前作品',exact:true}).click();
      await screenshot(page,'rename',label,'重命名弹窗');
      await page.getByRole('button',{name:'取消',exact:true}).click();
    });
    await step(label+' 回收站软删除与完整恢复',async()=>{
      await closeOverlays(page);
      const fixture=await seed(page,'CONTINUE','回收站完整恢复验收');await openWork(page,fixture);
      await page.locator('#bodyEditor').fill(source+'\n\n未提交草稿仍须完整保留。');
      await page.locator('.navigation-rail [data-action="open-work-switcher"]').click();
      await page.locator(`[data-action="request-trash-work"][data-recycle-work-id="${fixture.id}"]`).click();
      await screenshot(page,'recycle-trash-confirm',label,'移入回收站前明确确认，全部作品记录保留');
      const before=await page.evaluate(async id=>(await import('/browser-local/store.mjs')).readWork(id),fixture.id);
      await page.locator('[data-action="confirm-trash-work"]').click();
      await page.locator('#workSearchInput').waitFor();
      assert.equal(await page.locator(`[data-work-id="${fixture.id}"]`).count(),0);
      const trashed=await page.evaluate(async id=>(await import('/browser-local/store.mjs')).readWork(id),fixture.id);
      assert(trashed.deleted_at);assert.equal(trashed.revision,before.revision+1);
      assert.match(trashed.edit_draft.body,/未提交草稿/u);
      for(const field of ['versions','tasks','validation_runs','memories','annotations','adoption_history','edit_draft','current_version_id'])assert.deepEqual(trashed[field],before[field],field+' must survive soft delete');
      const denied=await page.evaluate(async id=>{try{await window.DramaGoBrowser.request('/api/bootstrap?work_id='+id);return null;}catch(error){return error.code;}},fixture.id);
      assert.equal(denied,'WORK_IN_RECYCLE_BIN');
      await page.locator('#sideSheet [data-action="open-recycle-bin"]').click();
      await page.locator(`[data-action="restore-work"][data-recycle-work-id="${fixture.id}"]`).waitFor();
      await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));
      await screenshot(page,'recycle-populated',label,'回收站可见作品与恢复入口，移动端无需隐藏侧栏');
      await page.locator(`[data-action="restore-work"][data-recycle-work-id="${fixture.id}"]`).click();
      await page.getByText('回收站是空的',{exact:true}).waitFor();
      await page.waitForFunction(()=>!document.querySelector('#toast').classList.contains('show'));
      await screenshot(page,'recycle',label,'恢复后的空回收站与返回作品入口');
      const restored=await page.evaluate(async id=>(await import('/browser-local/store.mjs')).readWork(id),fixture.id);
      assert.equal(restored.deleted_at,null);assert.equal(restored.revision,trashed.revision+1);
      for(const field of ['versions','tasks','validation_runs','memories','annotations','adoption_history','edit_draft','current_version_id'])assert.deepEqual(restored[field],before[field],field+' must survive restore');
      assert.deepEqual(restored.recycle_history.map(event=>event.action),['trash','restore']);
      await page.locator('#sideSheet [data-action="open-work-switcher"]').click();
      await page.locator(`[data-work-id="${fixture.id}"]`).click();
      await page.locator('#bodyEditor').waitFor();
      assert.equal(await page.locator('#bodyEditor').inputValue(),before.edit_draft.body);
    });
    await step(label+' 设置备份与导入失败',async()=>{
      await page.locator('.navigation-rail [data-action="open-settings"]').click();
      await page.getByRole('dialog').waitFor();
      await screenshot(page,'settings-backup',label,'设置、备份、导入及在线身份');
      const download=page.waitForEvent('download');
      await page.getByRole('button',{name:'下载完整作品备份',exact:true}).click();
      const file=await download;assert((await file.failure())===null);
      await screenshot(page,'backup-download',label,'备份下载完成反馈');
      const choose=page.waitForEvent('filechooser');
      await page.getByRole('button',{name:'导入完整备份',exact:true}).click();
      await (await choose).setFiles({name:'invalid-audit.json',mimeType:'application/json',buffer:Buffer.from('{invalid')});
      await page.waitForTimeout(100);
      await screenshot(page,'backup-import-error',label,'备份格式错误呈现');
      await page.getByRole('button',{name:'关闭',exact:true}).click();
    });
    await step(label+' Planner明确选择与分阶段授权',async()=>{
      const blank=await page.evaluate(()=>window.DramaGoBrowser.request('/api/works',{method:'POST',body:JSON.stringify({title:'Planner可选流程验收'})}));
      await openWork(page,{id:blank.work_id});await expandComposer(page);
      assert.equal(await page.locator('#useContentPlanner').isChecked(),false);
      await page.locator('#composerInput').fill('先整理人物冲突，再写完整故事。');
      await page.locator('#useContentPlanner').check();
      assert.equal(await page.locator('body').evaluate(element=>element.classList.contains('keyboard-open')),false,'checkbox focus must not be treated as software-keyboard input');
      await page.locator('.composer .send-button').scrollIntoViewIfNeeded();
      await screenshot(page,'planner-option',label,'明确选择额外一次故事规划调用，默认未选');
      const before=env.calls();await page.getByRole('button',{name:'提交生成',exact:true}).click();
      await page.locator('.consent-routes').waitFor();
      assert.equal(await page.locator('.consent-routes li').count(),5);
      assert.match(await page.locator('.consent-routes li').first().innerText(),/故事规划/u);
      await screenshot(page,'planner-consent',label,'故事规划、写作、按需格式修复和审核逐项列出，取消零模型调用');
      await page.getByRole('button',{name:'取消',exact:true}).click();assert.equal(env.calls(),before);
      assert.equal(await page.locator('#useContentPlanner').isChecked(),false);
    });
    for(const state of ['pending','blocked','unavailable','timeout']){
      await step(label+' 候选状态 '+state,async()=>{
        await seedCandidate(page,state);
        await screenshot(page,'candidate-'+state,label,'候选'+state+'状态与恢复入口');
        if(state==='blocked'||state==='unavailable'||state==='timeout'){
          const action=page.locator('[data-action="request-candidate-revalidation"]');
          if(await action.isVisible()){
            await action.click();await screenshot(page,'revalidation-'+state,label,'重新检查的模型与费用确认');await closeOverlays(page);
          }
        }
      });
    }
    await step(label+' 来源冲突与整篇重写确认',async()=>{
      const fixture=await seedCandidate(page,'passed');
      await page.evaluate(async({fixture,source})=>{
        await window.DramaGoBrowser.request('/api/versions/save',{method:'POST',body:JSON.stringify({
          work_id:fixture.id,title:'验收状态 · passed',content:source+'\n\n作者在另一页修改了正文。',source_version_id:fixture.version
        })});
      },{fixture,source});
      await page.locator('[data-action="adopt-candidate"]').click();
      await page.getByRole('heading',{name:/版本|正文|候选/}).last().waitFor();
      await screenshot(page,'source-conflict',label,'采用时来源正文已变化的版本保护');
      await closeOverlays(page);
      const fresh=await seed(page,'CREATE');await openWork(page,fresh);
      await expandComposer(page);await page.locator('#composerInput').fill('重新生成完整的剧本。');
      await page.getByRole('button',{name:'提交生成',exact:true}).click();
      await page.locator('[data-action="confirm-full-replacement"]').waitFor();
      await screenshot(page,'full-replacement-confirm',label,'已有正文整篇重写确认');
      await closeOverlays(page);
    });
    await step(label+' 写作失败与未知结果',async()=>{
      const fixture=await seed(page);await openWork(page,fixture);env.setTransport('writer-error');
      await trigger(page);await confirm(page);
      await page.locator('.composer-error').waitFor();
      assert.equal(await page.locator('.composer').evaluate(element=>getComputedStyle(element).opacity),'1');
      assert.match(await page.locator('.composer-error').innerText(),/[\u4e00-\u9fff]/u);
      assert.doesNotMatch(await page.locator('.composer-error').innerText(),/^PROVIDER_HTTP_429$/u);
      await screenshot(page,'writer-failed',label,'写作服务限流错误与保留输入');
      const retry=page.locator('[data-action="request-generation-retry"]');
      if(await retry.isVisible()){await retry.click();await screenshot(page,'retry-confirm',label,'手动重试费用确认');await closeOverlays(page);}
      env.setTransport('pass');
    });
    await step(label+' 远端未知结果的手动重试确认',async()=>{
      const fixture=await seed(page);await openWork(page,fixture);env.setTransport('writer-timeout');
      await trigger(page);await confirm(page);
      await page.locator('.composer-error').waitFor();
      await screenshot(page,'writer-outcome-unknown',label,'写作结果未知与保留输入');
      await page.locator('[data-action="request-generation-retry"]').click();
      await screenshot(page,'unknown-retry-confirm',label,'未知结果手动重试的费用说明');
      await closeOverlays(page);env.setTransport('pass');
    });
    await step(label+' 邮箱验证码登录流程',async()=>{
      const fixture=await seed(page);await openWork(page,fixture);
      await page.evaluate(()=>{window.__uiAuditAuth.signedIn=false;});
      await expandComposer(page);await page.locator('#composerInput').fill('继续写一个新场景。');
      await page.getByRole('button',{name:'提交生成',exact:true}).click();
      await page.getByRole('heading',{name:'邮箱验证码登录',exact:true}).waitFor();
      await screenshot(page,'login',label,'邮箱登录');
      await page.getByRole('button',{name:'发送验证码',exact:true}).click();
      await page.getByRole('textbox',{name:'邮箱',exact:true}).fill('invalid-email');
      await screenshot(page,'login-error',label,'空邮箱校验');
      await page.getByRole('textbox',{name:'邮箱',exact:true}).fill('audit@example.invalid');
      await page.getByRole('button',{name:'发送验证码',exact:true}).click();
      await screenshot(page,'login-code-sent',label,'验证码发送和倒计时');
      await page.getByRole('button',{name:'取消',exact:true}).click();
      await page.locator('#ideaInput').waitFor();
      assert.equal(await page.locator('#ideaInput').inputValue(),'');
      assert.equal(await page.locator('#bodyEditor').count(),0);
      assert.equal(await page.evaluate(()=>window.DramaGoBrowser.accountState().authenticated),false);
      await screenshot(page,'private-login-cancelled',label,'取消登录后私人作品保持锁定，不继续展示原账号草稿');
      const before=env.calls();
      await page.locator('.navigation-rail [data-action="open-settings"]').click();
      await page.getByRole('button',{name:'登录并打开私人作品',exact:true}).click();
      await page.getByRole('heading',{name:'输入邮箱验证码',exact:true}).waitFor();
      assert.equal(await page.locator('.auth-address strong').innerText(),'audit@example.invalid');
      await page.getByRole('textbox',{name:'六位验证码',exact:true}).fill('12');
      await page.getByRole('button',{name:'验证并登录',exact:true}).click();
      await screenshot(page,'login-code-invalid',label,'验证码位数错误提示');
      await page.getByRole('textbox',{name:'六位验证码',exact:true}).fill('123456');
      await page.getByRole('button',{name:'验证并登录',exact:true}).click();
      await page.waitForFunction(()=>window.DramaGoBrowser.accountState().authenticated===true&&!document.querySelector('.app-shell').inert);
      assert.equal(env.calls(),before);
      await screenshot(page,'private-unlocked',label,'验证码登录后私人作品解锁，模型尚未调用');
      await openWork(page,fixture);
      await trigger(page);
      await page.getByRole('button',{name:'确认并继续',exact:true}).waitFor();
      await screenshot(page,'login-success-consent',label,'登录成功后仍需主动确认创作请求');
      await page.getByRole('button',{name:'取消',exact:true}).click();
      assert.equal(env.calls(),before);
    });
    await step(label+' Windows启动失败页',async()=>{
      await page.goto(origin+'/audit-desktop/error.html');
      await page.locator('h1').waitFor();
      await screenshot(page,'desktop-start-error',label,'桌面应用启动失败的静态页面');
    });
    for(const phase of ['key','waiting','running','complete','error','expired'])await step(label+' 独立验收 '+phase,async()=>{
      await page.goto(origin+'/audit-verification/'+phase);await page.locator('main').waitFor();
      await screenshot(page,'verification-'+phase,label,'共享独立验收模板 '+phase);
      if(phase==='key')assert.equal(await page.locator('input[type="password"]').inputValue(),'');
    });
    index.checks.push({name:label+' 浏览器异常',status:env.errors.length?'FAIL':'PASS',errors:env.errors});
    await env.context.close();
  }
}finally{
  await browser?.close();
  server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
  index.finished_at=new Date().toISOString();
  if(verificationOnly)index.verification_followup={checked_at:new Date().toISOString(),checks:verificationChecks,real_model_requests:0};
  index.failures=failed;
  await writeFile(path.join(output,'index.json'),JSON.stringify(index,null,2));
  const cards=index.screens.map(s=>'<article><a href="'+s.file+'"><img loading="lazy" src="'+s.file+'"></a><h2>'+s.viewport+' · '+s.name+'</h2><p>'+s.description+'</p><small>横向溢出 '+s.horizontalOverflow+'</small></article>').join('');
  await writeFile(path.join(output,'index.html'),'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>DramaGo 全流程界面审查</title><style>body{margin:30px;background:#f5f6f3;font:14px system-ui;color:#25372b}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:24px}article{border:1px solid #dce3d9;padding:12px;border-radius:12px;background:white}img{width:100%;height:270px;object-fit:contain;background:#f8faf7}h2{font-size:16px}small{color:#65786a}</style><h1>DramaGo 全流程界面审查</h1><p>本地模拟身份与模型，不产生模型费用。</p><main>'+cards+'</main></html>');
}
console.log(JSON.stringify({mode:verificationOnly?'verification-only':'workflow',updated_screens:verificationOnly?verificationChecks.length:index.screens.length,
  screens:index.screens.length,checks:index.checks.length,failures:failed.length,mocked_model_requests:verificationOnly?0:index.mocked_model_requests,output}));
if(failed.length)process.exitCode=1;
