import {createService} from './service.mjs';
import {exportBackup,inspectBackup,importBackup} from './backup.mjs';
import {fail,requireAccountStorage,bindAccountStorage,lockAccountStorage,meta,captureStorageScope,assertStorageScope} from './store.mjs';
import {HOSTED_PROVIDER_IDS,providerById} from '../worker/provider-registry.mjs';
const providerLabel=id=>providerById(id)?.provider_name||id;
let testFault='';
let authState={authenticated:false,mode:'unknown',csrf_token:null,real_ai_enabled:false,ai_execution_mode:'disabled'};
const cloudAdapter=window.DramaGoCloudAdapter||null;
// A cloud release stays private even when its SDK or adapter fails to initialize.
const privateStorageRequired=Object.hasOwn(window,'__DRAMAGO_TENCENT_CONFIG__')||!!cloudAdapter;
const initializationError=privateStorageRequired&&!cloudAdapter?'ACCOUNT_COMPONENT_UNAVAILABLE':null;
let storageSubject=null;
let authEpoch=0;
let sessionReadSequence=0,customConfigurationRevision=0;
let customConfiguration=null;
let feedbackDraft=null;
if(privateStorageRequired)requireAccountStorage();
// Temporary model credentials exist only in this page's JavaScript closure.
// They are not written to IndexedDB, Web Storage, backups, URLs or logs.
const credentials=new Map();
const KEY_TTL_MS=30*60*1000;
function temporaryCredential(provider){
  const value=credentials.get(provider);
  if(!value||value.expiresAt<=Date.now()||value.subject!==storageSubject||provider==='custom'&&value.endpoint!==customConfiguration?.endpoint){credentials.delete(provider);return '';}
  return value.key;
}
function updateSession(session){
  const wasDegraded=authState.session_degraded===true;
  if(session?.session_degraded){
    const sameVerifiedAccount=!!storageSubject&&session.authenticated===true&&session.subject_hash===storageSubject;
    if(storageSubject&&!sameVerifiedAccount)lockPrivateAccount('identity');
    authState={...authState,...session,authenticated:sameVerifiedAccount,subject_hash:storageSubject,session_degraded:true,csrf_token:null};
    if(!wasDegraded)window.dispatchEvent(new CustomEvent('dramago:session-status-changed',{detail:{degraded:true,authenticated:sameVerifiedAccount}}));
    return authState;
  }
  const subject=session?.authenticated===true&&/^[a-f0-9]{64}$/u.test(session.subject_hash||'')?session.subject_hash:null;
  if(cloudAdapter&&subject!==storageSubject){
    feedbackDraft=null;
    credentials.clear();lockAccountStorage();storageSubject=subject;
    customConfigurationRevision++;customConfiguration=null;service.configureCustomProvider?.(null);
    if(subject)bindAccountStorage({subject,issuer:'tencent-cloudbase:dramago-v14-preview-d5bhad4950a4'});
    window.dispatchEvent(new CustomEvent('dramago:account-storage-changed',{detail:{authenticated:!!subject,subject_hash:subject,reason:'identity'}}));
  }
  authState={...session,authenticated:privateStorageRequired?!!subject:session?.authenticated===true,session_degraded:false};
  if(wasDegraded)window.dispatchEvent(new CustomEvent('dramago:session-status-changed',{detail:{degraded:false,authenticated:!!subject}}));
  return authState;
}
function lockPrivateAccount(reason='logout'){
  feedbackDraft=null;
  authEpoch++;credentials.clear();if(!privateStorageRequired)return;
  customConfigurationRevision++;customConfiguration=null;service.configureCustomProvider?.(null);
  lockAccountStorage();storageSubject=null;
  window.dispatchEvent(new CustomEvent('dramago:account-storage-changed',{detail:{authenticated:false,subject_hash:null,reason}}));
}
window.addEventListener('pagehide',()=>credentials.clear(),{capture:true});
window.addEventListener('dramago:auth-changed',async event=>{
  if(event.detail?.type==='logout'){
    lockPrivateAccount();
    updateSession({authenticated:false,mode:'cloudbase_email',csrf_token:null,real_ai_enabled:false,ai_execution_mode:'disabled',access_allowed:false});
    window.dispatchEvent(new CustomEvent('dramago:auth-ui-synced',{detail:{authenticated:false}}));
    return;
  }
  if(event.detail?.type==='login'){
    lockPrivateAccount('login');
    try{await http('/auth/session');}catch{/* Keep private storage locked until a verified session is available. */}
    window.dispatchEvent(new CustomEvent('dramago:auth-ui-synced',{detail:{authenticated:authState.authenticated===true}}));
  }
});
async function http(path,body){
  if(initializationError)fail(initializationError,'账号组件暂不可用，私人作品保持锁定。请检查网络后重新加载页面。');
  if(cloudAdapter){
    const epoch=authEpoch,sequence=path==='/auth/session'?++sessionReadSequence:null,data=await cloudAdapter.http(path,body);
    if(path==='/auth/session'){
      if(epoch!==authEpoch||sequence!==sessionReadSequence)fail('AUTH_SESSION_CHANGED','账号状态已变化，请重新操作。');
      updateSession(data);
      await loadCustomConfiguration({epoch,sequence});
      if(epoch!==authEpoch||sequence!==sessionReadSequence)fail('AUTH_SESSION_CHANGED','账号状态已变化，请重新操作。');
    }
    return data;
  }
  const headers=body?{'content-type':'application/json'}:{};if(body&&authState.csrf_token)headers['x-csrf-token']=authState.csrf_token;
  const r=await fetch(path,{method:body?'POST':'GET',headers,body:body?JSON.stringify(body):undefined,credentials:'same-origin',signal:AbortSignal.timeout(190000)});
  const data=await r.json();if(!r.ok){if(r.status===401)authState={authenticated:false,mode:authState.mode,csrf_token:null,real_ai_enabled:false,ai_execution_mode:'disabled'};fail(data.error?.code||'REQUEST_FAILED',data.error?.message||'请求失败');}
  if(path==='/auth/session'||path==='/auth/test-login')authState={...authState,...data};return data;
}
function modal(title,description,buttons,extra=null,beforeConfirm=null){
  return new Promise(resolve=>{
    const previousFocus=document.activeElement;
    const layer=document.getElementById('modalLayer');layer.hidden=false;layer.replaceChildren();
    const shell=document.querySelector('.app-shell'),wasInert=shell?.inert;
    if(shell)shell.inert=true;
    const box=document.createElement('section');box.className='modal';box.dataset.focusManaged='true';box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');
    if(extra?.classList.contains('feedback-form'))box.classList.add('feedback-modal');
    box.setAttribute('aria-labelledby','browserModalTitle');box.setAttribute('aria-describedby','browserModalDescription');
    const top=document.createElement('div');top.className='modal-top';const h=document.createElement('h2');h.id='browserModalTitle';h.tabIndex=-1;h.textContent=title;const p=document.createElement('p');p.id='browserModalDescription';p.textContent=description;top.append(h,p);box.append(top);
    if(extra)box.append(extra);const footer=document.createElement('footer');footer.className='modal-actions';
    let closed=false;
    const finish=value=>{
      if(closed||value&&beforeConfirm&&!beforeConfirm())return;closed=true;
      extra?.dispatchEvent(new Event('dramago:modal-close'));
      extra?.removeEventListener('dramago:request-close',requestClose);
      for(const input of extra?.querySelectorAll?.('input[type="password"]')||[])input.value='';
      window.removeEventListener('dramago:account-storage-changed',accountChanged);
      document.removeEventListener('keydown',keyboard,true);
      if(layer.contains(box)){layer.hidden=true;layer.replaceChildren();}
      if(shell)shell.inert=[...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].some(dialog=>dialog.getClientRects().length&&!dialog.closest('[hidden]'));
      if(previousFocus instanceof HTMLElement&&previousFocus.isConnected)previousFocus.focus({preventScroll:true});
      resolve(value);
    };
    const accountChanged=()=>finish(false);
    const requestClose=()=>finish(false);
    extra?.addEventListener('dramago:request-close',requestClose);
    window.addEventListener('dramago:account-storage-changed',accountChanged);
    const keyboard=event=>{
      if(event.key==='Escape'){
        event.preventDefault();event.stopImmediatePropagation();finish(false);
      }else if(event.key==='Tab'){
        const controls=[...box.querySelectorAll('button,input,select,textarea,a[href],[tabindex="0"]')].filter(element=>!element.disabled&&element.getClientRects().length);
        const next=event.shiftKey?controls.at(-1):controls[0];
        if(!controls.includes(document.activeElement)||(event.shiftKey?document.activeElement===controls[0]:document.activeElement===controls.at(-1))){
          event.preventDefault();next?.focus();
        }
        event.stopImmediatePropagation();
      }else if((event.ctrlKey||event.metaKey)&&['Enter','s'].includes(event.key)){
        event.preventDefault();event.stopImmediatePropagation();
      }
    };
    document.addEventListener('keydown',keyboard,true);
    for(const [label,value]of buttons){const btn=document.createElement('button');btn.type='button';btn.className=value?'primary-button':'text-button';btn.textContent=label;btn.onclick=()=>finish(value);footer.append(btn);}
    box.append(footer);layer.append(box);h.focus({preventScroll:true});
  });
}
async function ensureSession(){
  if(privateStorageRequired&&!storageSubject)await window.DramaGoBrowser?.prepareAuthRedirect?.();
  await http('/auth/session');
  if(authState.session_degraded)fail('AUTH_TEMPORARILY_UNAVAILABLE','账号连接暂时中断；本地作品仍可编辑和备份，联网后再确认 AI 或反馈提交。');
  if(authState.authenticated&&(!privateStorageRequired||storageSubject))return authState;
  if(authState.mode==='cloudbase_email'&&cloudAdapter){
    await window.DramaGoBrowser?.prepareAuthRedirect?.();
    await cloudAdapter.login();
    await http('/auth/session');
    if(authState.authenticated&&storageSubject)return authState;
    fail('AUTH_REQUIRED','尚未登录，私人作品保持锁定。');
  }
  if(authState.mode==='controlled'){
    const yes=await modal('AI 需要身份验证','本地验收使用受控身份，不验证真实邮箱，也不代表 Kinde 已通过。取消后本地编辑、保存和备份仍可使用。',[['取消',false],['使用受控测试身份',true]]);
    if(!yes)fail('AUTH_REQUIRED','未登录；本地编辑继续可用。');
    return http('/auth/test-login',{controlled_consent:true});
  }
  if(authState.mode==='kinde'){
    const yes=await modal('使用邮箱验证码登录','将前往 Kinde 完成邮箱验证码认证。当前作品、草稿、选区和操作类型会先保存；返回后不会自动调用 AI。',[['取消',false],['保存并前往登录',true]]);
    if(!yes)fail('AUTH_REQUIRED','未登录；本地编辑继续可用。');
    const returnTo=await window.DramaGoBrowser?.prepareAuthRedirect?.()||`${location.pathname}${location.search}`;
    location.assign(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
    fail('AUTH_REDIRECT_STARTED','正在前往身份验证；不会自动调用 AI。');
  }
  fail('AUTH_UNAVAILABLE','在线认证尚未配置；本地编辑继续可用。');
}
function selectedModels(models,stages){
  return stages.map(role=>role==='writer'||role.startsWith('format_repair')
    ?{role,provider:models?.writer_provider_id||models?.provider_id||'deepseek',model:models?.writer_model_id||'deepseek-v4-pro'}
    :{role,provider:models?.validator_provider_id||models?.provider_id||'deepseek',model:models?.validator_model_id||'deepseek-flash'})
    .map(route=>route.provider==='custom'?{...route,endpoint:customConfiguration?.endpoint}:route);
}
function normalizeCustomConfiguration(value){
  if(!value||value.enabled===false)return null;
  let endpoint;try{endpoint=new URL(String(value.endpoint||'').trim());}catch{fail('CUSTOM_ENDPOINT_REJECTED','请输入完整的 HTTPS 接口地址。');}
  if(endpoint.protocol!=='https:'||endpoint.port&&endpoint.port!=='443'||endpoint.username||endpoint.password||endpoint.search||endpoint.hash||endpoint.href.length>2048)fail('CUSTOM_ENDPOINT_REJECTED','接口需要 HTTPS 443 地址，不能含账号、密码、查询参数或片段。');
  const model=id=>{const clean=String(id||'').trim();if(!/^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,119}$/u.test(clean))fail('MODEL_ID_INVALID','模型 ID 请填写 1–120 个英文字母、数字或常用模型路径符号。');return clean;};
  return {endpoint:endpoint.href,writer_model_id:model(value.writer_model_id),validator_model_id:model(value.validator_model_id)};
}
async function loadCustomConfiguration({epoch=authEpoch,sequence=sessionReadSequence}={}){
  if(!storageSubject||authState.ai_execution_mode!=='byok'||!authState.available_providers?.includes('custom')){
    const changed=!!customConfiguration;
    customConfigurationRevision++;customConfiguration=null;credentials.delete('custom');service.configureCustomProvider?.(null);
    if(changed)window.dispatchEvent(new CustomEvent('dramago:models-changed'));
    return;
  }
  const scope=captureStorageScope(),revision=customConfigurationRevision,saved=await meta('custom_provider_configuration',undefined,scope);assertStorageScope(scope);
  if(epoch!==authEpoch||sequence!==sessionReadSequence)fail('AUTH_SESSION_CHANGED','账号状态已变化，请重新操作。');
  if(revision!==customConfigurationRevision)return;
  let config=null;try{config=normalizeCustomConfiguration(saved);}catch{/* Ignore malformed prior configuration, never a credential. */}
  const changed=JSON.stringify(config)!==JSON.stringify(customConfiguration);
  customConfiguration=config;service.configureCustomProvider?.(config);
  if(changed)window.dispatchEvent(new CustomEvent('dramago:models-changed'));
}
async function callAi(body){
  const common={...body,confirm_cost:true,confirm_disclosure:true};
  if(cloudAdapter?.providerPreview){
    if(authState.ai_execution_mode==='paid'){
      fail('BYOK_EDGE_PRIVACY_NOT_VERIFIED','腾讯 EdgeOne 的正文、临时 Key 与平台日志边界尚未完成验收；本页不会发送真实 BYOK 请求。');
    }
    const executionMode=body.execution_mode||'preview_mock';
    if(executionMode!==authState.ai_execution_mode||!['preview_mock','paid_smoke','byok'].includes(executionMode)){
      fail('EXECUTION_MODE_CHANGED','创作模式已变化，请重新确认本次请求。');
    }
    const key=executionMode==='byok'?temporaryCredential(body.provider):undefined;
    if(executionMode==='byok'&&!key)fail('TEMPORARY_KEY_REQUIRED',`请在设置中重新输入 ${providerLabel(body.provider)} 临时 Key；Key 在 30 分钟后失效。`);
    return cloudAdapter.providerPreview({...common,execution_mode:executionMode},key?{temporaryKey:key}:undefined);
  }
  return http('/proxy/ai',{...common,
    api_key:authState.ai_execution_mode==='paid'?temporaryCredential(body.provider)||undefined:undefined,
    controlled:authState.mode==='controlled_local_only',
    test_fault:authState.mode==='controlled_local_only'?testFault:undefined});
}
const service=createService({
  confirm:async(models,{stages=['writer','validator'],reason='generation'}={})=>{
    const authorizationRequestId=crypto.randomUUID();
    const session=await ensureSession(),routes=selectedModels(models,stages);
    if(routes.some(route=>route.provider==='custom'&&!route.endpoint))fail('CUSTOM_PROVIDER_DISABLED','请先在设置中保存自定义接口和模型。');
    const executionMode=cloudAdapter?.providerPreview?session.ai_execution_mode:undefined;
    if(executionMode&&!['preview_mock','paid_smoke','byok'].includes(executionMode))fail('WORKBENCH_PROVIDER_UNAVAILABLE','当前账号未开通此创作模式。');
    if(executionMode==='paid_smoke'&&routes.some(route=>!session.available_providers?.includes(route.provider))){
      fail('WORKBENCH_PROVIDER_UNAVAILABLE','本次选择的模型尚未在服务器配置，请选择已开通的模型。');
    }
    if(session.ai_execution_mode==='byok'||session.mode==='kinde_bff'&&session.ai_execution_mode==='paid')for(const route of routes)if(!temporaryCredential(route.provider))fail('TEMPORARY_KEY_REQUIRED',`请先在设置中输入 ${providerLabel(route.provider)} 临时 API Key。`);
    const roleLabel={planner:'故事规划',writer:'正文写作',format_repair_1:'格式修复 1（需要时）',format_repair_2:'格式修复 2（需要时）',validator:'内容审核'};
    const description=session.mode==='controlled_local_only'
      ?'本地模拟测试，使用受控结果，不产生真实模型费用。'
      :session.ai_execution_mode==='preview_mock'
        ?'云端预览替身，使用受控结果，不产生真实模型费用。'
        :executionMode==='paid_smoke'
          ?'真实模型测试。任务所需的文字将发给所选模型，费用由服务器配置的模型账号承担。请使用虚构测试文本。'
          :'本次任务需要的作品内容将发送给下列第三方模型，费用由你的模型账号承担。Key 只用于转发本次请求，不写入作品或控制数据库；刷新、退出或输入后 30 分钟即清除。';
    const summary=document.createElement('div');summary.className='modal-form consent-summary';
    const limit=document.createElement('p');limit.className='consent-limit';limit.textContent=`本次最多发送 ${stages.length} 次请求`;
    const list=document.createElement('ul');list.className='consent-routes';
    for(const route of routes){
      const item=document.createElement('li'),label=document.createElement('strong'),model=document.createElement('span');
      label.textContent=roleLabel[route.role]||route.role;model.textContent=`${providerLabel(route.provider)} · ${route.model}`;
      item.append(label,model);list.append(item);
      if(route.endpoint){const endpoint=document.createElement('small');endpoint.textContent=`将发送到：${route.endpoint}`;item.append(endpoint);}
    }
    const retryNote=document.createElement('p');retryNote.className='form-hint';retryNote.textContent='请求失败后需要你确认重试。关闭页面前，请等待结果并保存作品。';
    summary.append(limit,list,retryNote);
    const yes=await modal(reason==='revalidation'?'确认重新审核':'确认 AI 请求',description,[['取消',false],[reason==='revalidation'?'确认单次审核':'确认并继续',true]],summary);
    if(!yes)fail('CONSENT_REQUIRED','未确认；没有调用 Provider。');
    const authorization=await http('/proxy/authorize',{stages,models:routes,execution_mode:executionMode,confirm_cost:true,confirm_disclosure:true,request_id:authorizationRequestId});
    return executionMode?{...authorization,execution_mode:executionMode}:authorization;
  },
  call:callAi
});
function download(text,name,type){const a=document.createElement('a');a.href=URL.createObjectURL(new Blob([text],{type}));a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
async function openSettings({form={},onSave=()=>{},flush=async()=>{}}={}){
  try{await http('/auth/session');}catch{/* Settings remain available while private storage stays locked. */}
  const panel=document.createElement('div');panel.className='modal-form settings-form';
  const status=document.createElement('p');status.className='form-status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');status.tabIndex=-1;
  const showStatus=(text,tone='info')=>{status.textContent=text;status.dataset.tone=tone;};
  const showError=error=>showStatus(error?.message||'操作未完成，请稍后重试。','error');
  function section(title){
    const group=document.createElement('section');group.className='settings-section';
    const heading=document.createElement('h3');heading.className='settings-section-heading';heading.textContent=title;
    group.append(heading);panel.append(group);return group;
  }
  function field(group,text,value,{type='text',multiline=false,maxLength}={}){
    const label=document.createElement('label');label.className='settings-field';
    const caption=document.createElement('span');caption.textContent=text;
    const input=document.createElement(multiline?'textarea':'input');if(!multiline)input.type=type;
    input.value=value||'';if(maxLength)input.maxLength=maxLength;
    label.append(caption,input);group.append(label);return input;
  }
  function button(text,action,group=backup){
    const b=document.createElement('button');b.type='button';b.className='secondary-button';b.textContent=text;
    b.onclick=async()=>{b.disabled=true;try{await action();}catch(error){showError(error);}finally{b.disabled=false;}};
    group.append(b);return b;
  }
  const preferences=section('创作偏好');
  const preferenceGrid=document.createElement('div');preferenceGrid.className='settings-fields-grid';preferences.append(preferenceGrid);
  const length=field(preferenceGrid,'整篇与续写的目标字数',form.targetLength||'2000',{type:'number'});length.min='100';length.max='10000';length.required=true;
  const personLabel=document.createElement('label');personLabel.className='settings-field';
  const personCaption=document.createElement('span');personCaption.textContent='叙事人称';
  const person=document.createElement('select');
  for(const value of ['第一人称','第二人称','第三人称']){
    const option=document.createElement('option');option.value=value;option.textContent=value;person.append(option);
  }
  person.value=['第一人称','第二人称','第三人称'].includes(form.person)?form.person:'第二人称';
  personLabel.append(personCaption,person);preferenceGrid.append(personLabel);
  const tone=field(preferences,'故事风格',form.tone||'克制、有张力',{maxLength:500});tone.placeholder='例如：克制、有张力，或轻松幽默';
  const lengthNote=document.createElement('p');lengthNote.className='form-hint';lengthNote.textContent='目标字数是篇幅参考。局部改写参考选区长度，扩写参考选区的两倍。';preferences.append(lengthNote);
  const openingLabel=document.createElement('label');openingLabel.className='settings-checkbox';
  const seriesOpening=document.createElement('input');seriesOpening.type='checkbox';seriesOpening.checked=form.seriesOpening===true;
  const openingText=document.createElement('span');openingText.textContent='作为系列故事的开篇';openingLabel.append(seriesOpening,openingText);preferences.append(openingLabel);
  const contextSection=section('故事约束');
  const context=field(contextSection,'背景与已有设定',form.context,{multiline:true,maxLength:10000});context.rows=3;context.placeholder='人物背景、世界设定，以及需要承接的故事信息';
  const preserve=field(contextSection,'必须保留的内容',form.preserve,{multiline:true,maxLength:10000});preserve.rows=3;preserve.placeholder='例如：人物身份、已经发生的事件；每行写一项';
  const backupSection=section('作品备份');
  const note=document.createElement('p');note.className='settings-storage-note';note.textContent=cloudAdapter?'作品与草稿按登录账号隔离，保存在当前浏览器，退出后锁定。清除浏览器数据会删除本地作品，请定期下载完整备份，换设备时用备份恢复。请勿在共用设备上留下已下载的明文备份。':'作品与草稿保存在当前浏览器。请定期下载完整备份，换设备时通过备份恢复。';backupSection.append(note);
  const backup=document.createElement('div');backup.className='settings-actions';backupSection.append(backup);
  let importBusy=false;
  const setImportBusy=value=>{importBusy=value;for(const control of backup.querySelectorAll('button'))control.disabled=value;};
  function confirmDuplicates(count){
    return new Promise(resolve=>{
      const confirmation=document.createElement('section');confirmation.className='backup-confirmation';confirmation.setAttribute('aria-label','确认导入重复作品');
      const text=document.createElement('p');text.textContent=`发现 ${count} 部已存在的作品。继续时会跳过重复作品，只导入其他作品。`;
      const actions=document.createElement('div');actions.className='settings-actions';
      const cancel=document.createElement('button');cancel.type='button';cancel.className='secondary-button';cancel.textContent='取消导入';
      const confirm=document.createElement('button');confirm.type='button';confirm.className='primary-button';confirm.textContent='跳过重复并导入';
      const finish=value=>{panel.removeEventListener('dramago:modal-close',cancelOnClose);confirmation.remove();resolve(value);};
      const cancelOnClose=()=>finish(false);
      cancel.onclick=()=>finish(false);confirm.onclick=()=>finish(true);
      actions.append(cancel,confirm);confirmation.append(text,actions);backupSection.append(confirmation);
      panel.addEventListener('dramago:modal-close',cancelOnClose,{once:true});cancel.focus();
    });
  }
  button('下载完整作品备份',async()=>{const saved=await flush();if(saved===null&&document.querySelector('#syncState')?.textContent.includes('正在'))throw new Error('请等待草稿保存完成。');download(await exportBackup(),`DramaGo-browser-backup-${Date.now()}.json`,'application/json');showStatus('已发起备份下载，请在浏览器中确认下载完成。完整备份包含版本历史。','success');});
  button('导入完整备份',async()=>{const input=document.createElement('input');input.type='file';input.accept='.json';input.onchange=async()=>{
    const file=input.files[0];if(!file)return;if(importBusy){showStatus('正在导入另一个文件，请稍候。');return;}setImportBusy(true);
    try{
    if(file.size>25*1024*1024)throw new Error('备份超过 25 MiB。');const text=await file.text(),review=await inspectBackup(text);
    if(panel.isConnected===false)return;
    if(review.duplicates.length&&!await confirmDuplicates(review.duplicates.length)){showStatus('已取消导入。');return;}
    if(panel.isConnected===false)return;
    const r=await importBackup(text,{skipDuplicates:review.duplicates.length>0});showStatus(`导入成功：已恢复 ${r.imported} 部作品，跳过 ${r.skipped} 部。请关闭设置后刷新作品列表核对。`,'success');
  }catch(error){showError(error);}finally{setImportBusy(false);}};input.click();});
  button('导入 TXT / Markdown 为新作品',async()=>{const input=document.createElement('input');input.type='file';input.accept='.txt,.md';input.onchange=async()=>{
    const file=input.files[0];if(!file)return;if(importBusy){showStatus('正在导入另一个文件，请稍候。');return;}setImportBusy(true);
    try{
    if(file.size>400000)throw new Error('文本文件过大。');const text=await file.text();if(panel.isConnected===false)return;
    const w=await service.request('/api/works',{method:'POST',body:JSON.stringify({title:file.name.replace(/\.(txt|md)$/iu,'')})});
    await service.request('/api/versions/save',{method:'POST',body:JSON.stringify({work_id:w.work_id,title:w.work.title,content:text,source_version_id:null})});location.href=`/?work_id=${w.work_id}`;
  }catch(error){showError(error);}finally{setImportBusy(false);}};input.click();});
  const account=section('在线账号');
  const accountNote=document.createElement('p');accountNote.className='form-hint';accountNote.textContent=authState.session_degraded?(storageSubject?'账号连接暂时中断。本地作品仍可编辑和备份，AI 和反馈提交需恢复连接后确认。':'账号连接暂时中断，身份尚未验证，私人作品保持锁定。请恢复网络后重新登录。'):authState.authenticated?'当前已登录，生成前会逐次确认模型和费用。':'登录后可打开本账号在此浏览器的作品，并配置自己的模型 Key。';account.append(accountNote);
  const clearAccountFields=()=>{accountNote.textContent='当前已退出在线账号。';for(const input of panel.querySelectorAll('input[type="password"]'))input.value='';};
  const accountChanged=event=>{if(event.detail?.type==='logout')clearAccountFields();};
  window.addEventListener('dramago:auth-changed',accountChanged);
  panel.addEventListener('dramago:modal-close',()=>window.removeEventListener('dramago:auth-changed',accountChanged),{once:true});
  button('登录并打开私人作品',async()=>{await ensureSession();showStatus('已登录，私人作品已解锁。','success');},account);
  button('退出在线身份',async()=>{const wasAuthenticated=authState.authenticated;lockPrivateAccount();const result=wasAuthenticated?await http('/auth/logout',{}):{};updateSession({authenticated:false,mode:authState.mode,csrf_token:null,real_ai_enabled:false,ai_execution_mode:'disabled'});clearAccountFields();showStatus('已退出在线账号，私人作品已锁定，本页临时 Key 已清除。','success');if(result.logout_url)location.assign(result.logout_url);},account);
  button('意见反馈',()=>{panel.dispatchEvent(new Event('dramago:request-close'));return openFeedback();},account);
  if(['paid','byok'].includes(authState.ai_execution_mode)){
    const keys=section('临时模型 Key');
    const keyNote=document.createElement('p');keyNote.className='form-hint';keyNote.textContent='Key 仅保存在本页内存，30 分钟后失效；刷新、关闭或退出时清除。生成时会转发给你选择的模型，按模型平台的账户计费。';keys.append(keyNote);
    for(const providerId of [...HOSTED_PROVIDER_IDS,...(authState.available_providers?.includes('custom')?['custom']:[])]){
    const labelText=`${providerLabel(providerId)} 临时 API Key`;
    const keyLabel=document.createElement('label');keyLabel.className='settings-field';keyLabel.textContent=labelText;
    const key=document.createElement('input');key.type='password';key.autocomplete='off';key.spellcheck=false;key.placeholder=temporaryCredential(providerId)?'已设置临时 Key；输入可替换':'仅在本页保留，30 分钟后失效';
    keyLabel.append(key);keys.append(keyLabel);key.addEventListener('input',()=>{
      const value=key.value.trim();
      if(value){
        const expiresAt=Date.now()+KEY_TTL_MS;let endpoint=null;
        if(providerId==='custom'){try{endpoint=new URL(customFields?.endpoint.value||customConfiguration?.endpoint||'').href;}catch{/* Incomplete endpoint cannot authorize a credential. */}}
        credentials.set(providerId,{key:value,subject:storageSubject,expiresAt,...(providerId==='custom'?{endpoint}:{})});
        setTimeout(()=>{if(credentials.get(providerId)?.expiresAt===expiresAt){credentials.delete(providerId);key.value='';}},KEY_TTL_MS);
      }else credentials.delete(providerId);
    });
    }
  }
  let customFields=null;
  if(authState.ai_execution_mode==='byok'&&authState.available_providers?.includes('custom')){
    const advanced=document.createElement('details');advanced.className='settings-test-tools';
    const summary=document.createElement('summary');summary.textContent='高级：自定义兼容接口';advanced.append(summary);
    const note=document.createElement('p');note.className='form-hint';note.textContent='仅填写你信任的 OpenAI 兼容 Chat Completions 接口。生成时，该服务会收到作品内容和对应 Key。仅支持公网 HTTPS 443；服务器拒绝内网地址及重定向。请先填写接口地址，再填对应 Key；更换地址后需重新填写 Key。';advanced.append(note);
    const label=document.createElement('label');label.className='settings-checkbox';
    const enabled=document.createElement('input');enabled.type='checkbox';enabled.checked=!!customConfiguration;
    const text=document.createElement('span');text.textContent='在模型菜单中显示这个自定义服务';label.append(enabled,text);advanced.append(label);
    const endpoint=field(advanced,'完整 API 请求地址',customConfiguration?.endpoint,{type:'url',maxLength:2048});endpoint.placeholder='https://api.example.com/v1/chat/completions';endpoint.autocomplete='off';
    const writer=field(advanced,'自定义写作模型 ID',customConfiguration?.writer_model_id,{maxLength:120});
    const validator=field(advanced,'自定义审核与规划模型 ID',customConfiguration?.validator_model_id,{maxLength:120});
    customFields={enabled,endpoint,writer,validator};panel.append(advanced);
  }
  let faultSelect=null;
  if(authState.mode==='controlled_local_only'||authState.mode==='controlled'){
    const tools=document.createElement('details');tools.className='settings-test-tools';
    const summary=document.createElement('summary');summary.textContent='本地测试选项';tools.append(summary);
    const faultLabel=document.createElement('label');faultLabel.className='settings-field';faultLabel.textContent='受控故障注入（只在本地测试可用）';faultSelect=document.createElement('select');for(const [v,t]of [['','正常替身'],['401','HTTP 401'],['403','HTTP 403'],['429','HTTP 429'],['timeout','超时未知'],['invalid_json','非法 JSON']]){const o=document.createElement('option');o.value=v;o.textContent=t;faultSelect.append(o);}faultSelect.value=testFault;faultLabel.append(faultSelect);
    tools.append(faultLabel);panel.append(tools);
  }
  panel.append(status);
  const validate=()=>{
    if(customFields?.enabled.checked){try{normalizeCustomConfiguration({endpoint:customFields.endpoint.value,writer_model_id:customFields.writer.value,validator_model_id:customFields.validator.value});}catch(error){showError(error);return false;}}
    if(length.checkValidity())return true;
    showStatus('目标字数请填写 100 到 10000 之间的整数。','error');length.setAttribute('aria-invalid','true');length.focus();return false;
  };
  length.addEventListener('input',()=>length.removeAttribute('aria-invalid'));
  if(await modal('设置与作品备份','调整创作偏好，管理当前浏览器中的作品。',[['关闭',false],['保存设置',true]],panel,validate)){
    if(customFields){
      const scope=captureStorageScope(),config=customFields.enabled.checked?normalizeCustomConfiguration({endpoint:customFields.endpoint.value,writer_model_id:customFields.writer.value,validator_model_id:customFields.validator.value}):null;
      customConfigurationRevision++;
      await meta('custom_provider_configuration',config,scope);assertStorageScope(scope);
      if(config?.endpoint!==customConfiguration?.endpoint){
        const credential=credentials.get('custom');
        if(!config||credential?.endpoint!==config.endpoint)credentials.delete('custom');
      }
      customConfiguration=config;service.configureCustomProvider?.(config);
      window.dispatchEvent(new CustomEvent('dramago:models-changed'));
    }
    if(faultSelect)testFault=faultSelect.value;
    onSave({targetLength:length.value,person:person.value,tone:tone.value,context:context.value,preserve:preserve.value,seriesOpening:seriesOpening.checked});
  }
}
async function openFeedback(){
  try{await http('/auth/session');}catch{/* Show availability without sending anything. */}
  if(!feedbackDraft||feedbackDraft.subject!==storageSubject)feedbackDraft={subject:storageSubject,category:'problem',message:'',reply_email:'',request_id:null,status:'draft'};
  const draft=feedbackDraft,subject=storageSubject;
  const panel=document.createElement('div');panel.className='modal-form feedback-form';
  const privacy=document.createElement('p');privacy.className='feedback-privacy';privacy.textContent='你填写的类别、说明和可选回复邮箱将发送至本站管理员的反馈邮箱。请勿填写密码、模型 Key 或其他私密信息。';panel.append(privacy);
  function field(labelText,element,id){const label=document.createElement('label');label.className='settings-field';const span=document.createElement('span');span.textContent=labelText;element.id=id;label.append(span,element);panel.append(label);return element;}
  const category=field('反馈类别',document.createElement('select'),'feedbackCategory');
  for(const[value,label]of [['problem','功能问题'],['content','内容质量'],['suggestion','改进建议'],['other','其他']]){const option=document.createElement('option');option.value=value;option.textContent=label;category.append(option);}category.value=draft.category;
  const message=field('反馈说明（最多 2000 字）',document.createElement('textarea'),'feedbackMessage');message.rows=6;message.maxLength=2000;message.value=draft.message;
  const counter=document.createElement('small');counter.className='feedback-counter';panel.append(counter);
  const reply=field('回复邮箱（可选）',document.createElement('input'),'feedbackReplyEmail');reply.type='email';reply.maxLength=254;reply.autocomplete='off';reply.value=draft.reply_email;
  const status=document.createElement('p');status.className='form-status';status.setAttribute('role','status');status.setAttribute('aria-live','polite');panel.append(status);
  const actions=document.createElement('div');actions.className='feedback-actions';
  const submit=document.createElement('button');submit.id='submitFeedback';submit.type='button';submit.className='primary-button';
  const copy=document.createElement('button');copy.type='button';copy.className='secondary-button';copy.textContent='复制反馈内容';
  const fresh=document.createElement('button');fresh.type='button';fresh.className='secondary-button';fresh.textContent='填写新的反馈';
  actions.append(submit,copy,fresh);panel.append(actions);
  const update=()=>{
    counter.textContent=`${message.value.length} / 2000`;
    const ready=!!subject&&!authState.session_degraded&&authState.feedback_available===true;
    submit.disabled=!ready||draft.status==='sending'||draft.status==='accepted';
    submit.textContent=draft.status==='sending'?'正在提交…':draft.status==='unknown'?'使用原编号核对结果':'提交并发送反馈';
    const frozen=['sending','unknown','accepted'].includes(draft.status);
    category.disabled=frozen||!subject;message.readOnly=frozen;reply.readOnly=frozen;fresh.hidden=draft.status!=='accepted';
    status.dataset.tone=draft.status==='accepted'?'success':draft.status==='unknown'||draft.status==='failed'?'error':'info';
    if(draft.status==='accepted')status.textContent=`邮件服务已接收这条反馈，反馈编号 ${draft.reference_id||draft.request_id}。是否进入收件箱取决于邮件投递与收件服务，不保证已送达。`;
    else if(draft.status==='unknown')status.textContent=`本次提交结果暂时无法确认，可能已被接收。内容和请求编号 ${draft.request_id} 已保留，系统不会自动重发。你可以使用原编号核对结果。`;
    else if(draft.status==='sending')status.textContent='正在提交，请等待本次结果；重复点击不会再次发送。';
    else if(draft.error)status.textContent=draft.error;
    else if(!subject)status.textContent=initializationError?'账号组件暂不可用，请恢复连接后重新加载。':'请先登录后提交反馈；反馈不需要模型 Key。';
    else if(authState.session_degraded)status.textContent='账号连接暂时中断，内容已保留。恢复连接后再提交反馈。';
    else if(!authState.feedback_available)status.textContent='反馈邮件服务尚未配置，当前无法站内发送。你可填写并复制内容，稍后再提交；这里不会用打开邮件客户端冒充已发送。';
    else status.textContent='提交会自动发送此表单内容，不调用任何模型。';
  };
  for(const control of [category,message,reply])control.addEventListener('input',()=>{
    if(['sending','unknown','accepted'].includes(draft.status))return;
    draft.category=category.value;draft.message=message.value;draft.reply_email=reply.value;
    draft.status='draft';draft.error=null;draft.request_id=null;update();
  });
  copy.onclick=async()=>{try{await navigator.clipboard.writeText(`[${category.selectedOptions[0]?.textContent||draft.category}]\n${message.value}${reply.value?`\n回复邮箱：${reply.value}`:''}`);status.textContent='反馈内容已复制；尚未因此发送邮件。';}catch{status.textContent='无法自动复制，请在说明框选择并复制文字。';}};
  fresh.onclick=()=>{draft.category='problem';draft.message='';draft.reply_email='';draft.request_id=null;draft.status='draft';draft.error=null;category.value=draft.category;message.value='';reply.value='';update();message.focus();};
  submit.onclick=async()=>{
    if(submit.disabled||draft.status==='sending')return;
    if(!['problem','content','suggestion','other'].includes(category.value)||!message.value.trim()||message.value.trim().length>2000){draft.error='请选择反馈类别，并填写 1–2000 字说明。';update();message.focus();return;}
    if(reply.value.trim()&&(reply.value.trim().length>254||!/^\S+@\S+\.\S+$/u.test(reply.value.trim()))){draft.error='请输入有效回复邮箱，或留空。';update();reply.focus();return;}
    draft.category=category.value;draft.message=message.value.trim();draft.reply_email=reply.value.trim();
    if(draft.status==='failed'&&draft.deliveryFailed)draft.request_id=null;
    draft.request_id||=crypto.randomUUID();draft.status='sending';draft.error=null;draft.deliveryFailed=false;update();
    const body={category:draft.category,message:draft.message,...(draft.reply_email?{reply_email:draft.reply_email}:{}),request_id:draft.request_id};
    try{
      const scope=captureStorageScope();await ensureSession();assertStorageScope(scope);
      if(feedbackDraft!==draft||subject!==storageSubject)return;
      if(authState.feedback_available!==true)fail('FEEDBACK_UNAVAILABLE','反馈邮件服务尚未配置，当前无法提交。');
      const result=await http('/api/feedback',body);
      if(feedbackDraft!==draft||subject!==storageSubject)return;
      if(result.status==='accepted'&&result.request_id===draft.request_id){draft.reference_id=/^FB-[A-F0-9]{18}$/u.test(result.reference_id||'')?result.reference_id:null;draft.status='accepted';}
      else if(['unknown','pending'].includes(result.status))draft.status='unknown';
      else throw Object.assign(new Error('FEEDBACK_OUTCOME_UNKNOWN'),{code:'FEEDBACK_OUTCOME_UNKNOWN'});
    }catch(error){
      if(feedbackDraft!==draft||subject!==storageSubject)return;
      const explanations={FEEDBACK_UNAVAILABLE:'反馈邮件服务尚未配置，内容已保留，请稍后再提交。',FEEDBACK_RATE_LIMITED:'反馈次数已达上限，内容已保留。',FEEDBACK_BUSY:'反馈发送通道正忙，内容已保留，请稍后明确重试。',FEEDBACK_INVALID:'反馈格式未通过检查，请核对 1–2000 字说明和回复邮箱。',FEEDBACK_SECRET_DETECTED:'说明中疑似包含 Key 或凭据，请删除秘密后再提交。',FEEDBACK_DELIVERY_FAILED:'邮件服务明确未接收本次反馈，内容已保留。再次点击发送会建立新的请求编号。',FEEDBACK_IDEMPOTENCY_CONFLICT:'此请求编号已绑定其他内容，请修改内容后作为新的反馈提交。',AUTH_TEMPORARILY_UNAVAILABLE:'账号连接暂时中断，内容已保留，请恢复连接后再提交。'};
      if(explanations[error.code]){draft.status='failed';draft.error=explanations[error.code];draft.deliveryFailed=error.code==='FEEDBACK_DELIVERY_FAILED';}
      else draft.status='unknown';
    }
    if(panel.isConnected)update();
  };
  if(!subject&&!initializationError){const signIn=document.createElement('button');signIn.type='button';signIn.className='secondary-button';signIn.textContent='登录后提交反馈';signIn.onclick=()=>ensureSession().catch(error=>{status.textContent=error.message;});panel.prepend(signIn);}
  update();await modal('意见反馈','提交后自动发送到固定收件人；无需模型 Key，不产生模型调用。',[['关闭',false]],panel);
}
async function privateRequest(path,options={}){
  if(!privateStorageRequired)return service.request(path,options);
  const p=new URL(path,location.origin).pathname;
  if(p==='/api/local/status')return {runtime:'browser-indexeddb',provider:initializationError?{...service.provider,configured:false,missing:['账号组件不可用']}:service.provider,backups:[],account_storage_locked:!storageSubject,initialization_error:initializationError,session_degraded:authState.session_degraded===true,feedback_available:authState.feedback_available===true,key_providers:Object.fromEntries(HOSTED_PROVIDER_IDS.map(id=>[id,!!temporaryCredential(id)]))};
  if(!storageSubject){
    if(p==='/api/local/works'||p==='/api/local/recycle-bin')return {works:[]};
    if(p==='/api/bootstrap')return {work:null,current_version:null,versions:[],provider:service.provider};
    await ensureSession();
    fail('ACCOUNT_STORAGE_LOCKED','登录完成，请核对保留的输入，再明确执行本次操作。');
  }
  return service.request(path,options);
}
async function production(action,body={}){
  const allowed=['account','connect','connect-complete','disconnect','create','get','list','quote','sample','episode','redo','download','reference'];
  if(!allowed.includes(action))throw Object.assign(new Error('制作操作无效'),{code:'REQUEST_INVALID'});
  const epoch=authEpoch;
  if(privateStorageRequired){
    if(!cloudAdapter?.production||!storageSubject)throw Object.assign(new Error('请先登录 DramaGo'),{code:'AUTH_REQUIRED'});
    const result=await cloudAdapter.production(action,body);
    if(epoch!==authEpoch)throw Object.assign(new Error('账号已切换'),{code:'AUTH_SESSION_CHANGED'});
    return result;
  }
  const response=await fetch('/api/production/'+action,{method:'POST',credentials:'same-origin',redirect:'error',
    headers:{'content-type':'application/json','x-dramago-desktop':'1'},body:JSON.stringify(body),
    signal:AbortSignal.timeout(action==='download'?330000:35000)});
  if(action==='download'&&response.ok)return response.blob();
  const result=await response.json().catch(()=>({error:'PRODUCTION_UNAVAILABLE'}));
  if(!response.ok)throw Object.assign(new Error(result.error||'PRODUCTION_UNAVAILABLE'),{code:result.error||'PRODUCTION_UNAVAILABLE'});
  return result;
}
window.DramaGoBrowser={request:privateRequest,production,openSettings,openFeedback,login:ensureSession,accountState:()=>({authenticated:!!storageSubject,privateStorage:privateStorageRequired,degraded:authState.session_degraded===true})};
if(cloudAdapter){try{await http('/auth/session');}catch{lockPrivateAccount();}}
await import('/workbench.js');
