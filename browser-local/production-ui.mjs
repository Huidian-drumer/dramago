import {maxShotSeconds,productionModels,quoteProduction} from './production-pricing.mjs';

const maxProductionShots=80;
const shotLimitMessage=`每个在线制作项目最多 ${maxProductionShots} 个镜头，请按集整理剧本。`;
const nativeSoundModels=new Set(['kling-video-v3_0_turbo','kling-video-v4_0','kling-video-v4_0_flash']);

export function createProductionDesk({project:p, transport, isCurrent, isChanged, escape:h, selectedJob, rememberJob}) {
  const models=productionModels, money=value=>Number.isFinite(value)?`${Number(value.toFixed(2)).toLocaleString('zh-CN',{maximumFractionDigits:2})} 灵感值`:'待核价';
  const options={model:models[0]?.id||'',resolution:'720p',audio:true,duration:5,overrides:{},sampleIndex:0,budget:'',purchasePrice:'',notes:'',references:[]};
  const omniModel='kling-video-v3_0_omni';
  const durationAt=i=>options.overrides[i]??options.duration;
  const durationsForBoard=()=>p.shots.map((_,i)=>durationAt(i));
  function estimateText(credits){
    const yuan=credits*Number(options.purchasePrice)/100;
    return Number.isFinite(credits)&&Number(options.purchasePrice)>0&&Number.isFinite(yuan)?money(credits)+'（约 ¥'+yuan.toFixed(2)+'）':money(credits);
  }
  const state={account:null,error:'',checkedAt:null,loading:false,jobs:[],job:null,jobId:selectedJob,jobError:'',busy:false,review:null,confirmation:null};
  let host=null,poll=null,popup=null,watchPopup=null,disposed=false,media=null,sequence=0;
  const active=()=>!disposed&&isCurrent()&&host?.isConnected;
  const el=id=>host?.querySelector('#'+id);
  const approved=()=>p.board.approved&&!isChanged();
  const validBudget=()=>options.budget.trim()!==''&&Number.isFinite(Number(options.budget))&&Number(options.budget)>0;
  const priced=(model,durations)=>quoteProduction({model,resolution:options.resolution,audio:options.audio,durations});
  function explain(error,fallback) {
    const known={AUTH_REQUIRED:'请先登录 DramaGo。',DESKTOP_SESSION_REQUIRED:'请重新打开本机制作台，以恢复本机访问权限。',AUTH_SESSION_CHANGED:'账户已切换，请重新打开制作台。',K_ACCOUNT_NOT_CONNECTED:'请连接自己的可灵账号。',
      KLING_NOT_CONNECTED:'请连接自己的可灵账号。',PRODUCTION_UNAVAILABLE:'当前环境暂未提供在线制作服务。',PRODUCTION_DISABLED:'当前环境尚未启用在线制作。',GENERATION_DISABLED:'当前环境尚未启用在线生成。',
      KLING_SETTING_UNAVAILABLE:'当前账号不支持这一组生成参数。',KLING_REFERENCE_MODE_UNAVAILABLE:'当前账号尚未开放模型参考图生成。',PRODUCTION_STORAGE_FULL:'私人素材空间暂满，请稍后再试。',
      PRODUCTION_UNCERTAIN_SIBLING:'已有镜头仍在核对可灵结果，请先查看制作进度。',PRODUCTION_SAMPLE_ALREADY_REQUESTED:'样片已提交，请到制作记录查看进度。',
      REQUEST_TOO_LARGE:'剧本和分镜合计较长，可先选择其中一集制作。',PRODUCTION_AUTH_REQUIRED:'请登录 DramaGo 后查看私人制作记录。',
      KLING_BALANCE_UNAVAILABLE:'当前可灵余额无法核实，请刷新后再试。',KLING_BALANCE_INSUFFICIENT:'可用余额不足，已有排队任务可能占用部分灵感值。',
      PRODUCTION_BUDGET_EXCEEDED:'服务端核算的费用超过本次确认金额，请重新查看报价。',PRODUCTION_MEDIA_DELIVERY_DISABLED:'当前环境尚未配置视频接收，请稍后再试。',
      PRODUCTION_PROJECT_INVALID:`制作项目需要有效的标题、剧本以及 1 至 ${maxProductionShots} 个镜头。`};
    const code=error?.code||error?.message;return known[code]||(!code||/^[A-Z0-9_]+$/u.test(code)?fallback:error.message||fallback);
  }
  function mount(node){
    host=node;host.innerHTML=`<header class="production-stage"><h2>可灵在线制作</h2><span id="koAccountStatus" role="status"></span></header>
      <div class="ko-account"><div id="koBalance"></div><div class="ko-account-buttons"><button type="button" class="text-button" data-ko="refresh">刷新余额</button><button type="button" class="text-button" data-ko="connect" hidden>连接我的可灵账号</button><button type="button" class="text-button" data-ko="disconnect" hidden>解除连接</button></div></div>
      <div class="ko-options"><label>视频模型<select id="koModel">${models.map(m=>`<option value="${h(m.id)}">${h(m.label)}</option>`).join('')}</select></label>
      <label>清晰度<select id="koResolution"><option value="720p">720p</option><option value="1080p">1080p</option></select></label>
      <label>单镜时长（秒）<input id="koDuration" min="3" max="${maxShotSeconds(options.model)}" step="1" type="number"></label>
      <label>声音<select id="koAudio"><option value="yes">生成画面与原生声音</option><option value="no">仅生成画面</option></select></label>
      <label>样片镜头<select id="koSampleIndex">${p.shots.map((_,i)=>`<option value="${i}">镜头 ${i+1}</option>`).join('')}</select></label>
      <label>本项目预算上限（灵感值）<input id="koBudget" type="number" step="0.01" min="0.01" placeholder="输入可接受的最高用量"></label></div>
      <details class="ko-shot-times"><summary>人物与场景参考（可选）</summary><label>制作说明<textarea rows="3" maxlength="3000" id="koNotes" placeholder="例如：母女穿着始终一致；这场戏在深夜的面馆里。"></textarea></label>
      <label>角色或场景参考图<input type="file" accept="image/png,image/jpeg" multiple id="koReferences"></label><small>最多 4 张 JPG 或 PNG，每张最多 4 MB。使用参考图需选可灵 3.0 Omni。</small>
      <ul id="koReferenceList" class="ko-items"></ul><small>点「保存参考并创建制作项目」会将剧本和所选素材保存到你的 DramaGo 账号。确认生成费用后，才会把制作说明、镜头和参考图交给可灵。</small></details>
      <details class="ko-shot-times"><summary>逐镜调整时长</summary><div class="ko-options">${p.shots.map((_,i)=>`<label>镜头 ${i+1}（秒）<input type="number" min="3" max="${maxShotSeconds(options.model)}" step="1" data-ko-duration="${i}" placeholder="跟随单镜时长" value="${options.overrides[i]??''}"></label>`).join('')}</div></details>
      <details class="ko-shot-times"><summary>估算说明与人民币换算</summary><p>不同购买渠道的灵感值单价可能不同。</p><label>我的购买价（元 / 100 灵感值，可选）<input type="number" min="0.01" step="any" id="koPurchasePrice" placeholder="例如按自己的实付金额换算"></label></details>
      <p id="koCapabilities"></p><div id="koCosts"></div><div id="koJobs"></div><div id="koPlayback"></div><div id="koConfirmation" aria-live="polite"></div><p id="koMessage" role="status"></p>`;
    el('koModel').value=options.model;el('koResolution').value=options.resolution;el('koDuration').value=options.duration;el('koSampleIndex').value=options.sampleIndex;el('koAudio').value=options.audio?'yes':'no';el('koBudget').value=options.budget;
    el('koPurchasePrice').value=options.purchasePrice;el('koNotes').value=options.notes;renderReferences();host.oninput=updateOptions;host.onclick=onClick;
    host.onchange=e=>{if(e.target.id==='koJobChoice'&&!state.busy)void refreshJobs(e.target.value,true);
      if(e.target.id==='koReferences'){try{addReferences(e.target.files);}catch(error){message(error.message);}finally{e.target.value='';}}};
    setAccountOptions();renderAccount();renderCosts();renderJobs();renderConfirmation();
    if(!state.checkedAt&&!state.loading)void refresh();
  }
  function updateOptions(e){
    const id=e.target.id;
    const item=e.target.dataset.koDuration;
    if(item!==undefined){if(e.target.value==='')delete options.overrides[item];else options.overrides[item]=e.target.valueAsNumber;}
    else if(!['koModel','koResolution','koDuration','koAudio','koSampleIndex','koBudget','koPurchasePrice','koNotes'].includes(id))return;
    if(id==='koModel')options.model=e.target.value;
    if(id==='koResolution')options.resolution=e.target.value;
    if(id==='koDuration')options.duration=e.target.valueAsNumber;
    if(id==='koAudio')options.audio=e.target.value==='yes';
    if(id==='koSampleIndex')options.sampleIndex=Number(e.target.value);
    if(id==='koBudget')options.budget=e.target.value;
    if(id==='koPurchasePrice')options.purchasePrice=e.target.value;
    if(id==='koNotes')options.notes=e.target.value;
    if(id==='koModel')setAccountOptions();
    state.confirmation=null;renderCosts();renderJobs();renderConfirmation();
  }
  function renderAccount(){
    if(!active())return;
    const a=state.account;
    el('koAccountStatus').textContent=state.loading?'正在刷新':state.error?'读取失败':a?.connected?'已连接':a?.canConnect?'待连接':'暂未接入';
    const balance=typeof a?.balance==='number'&&Number.isFinite(a.balance)?a.balance:null;
    const checked=state.checkedAt&&new Date(state.checkedAt);
    el('koBalance').innerHTML=`<strong>${state.error?'余额暂时无法读取':a?.connected?balance===null?'可灵暂未返回余额':money(balance):a?.canConnect?'连接后查看你的可灵余额':'当前环境未启用可灵账号连接'}</strong>
      ${state.error?`<small>${h(state.error)}</small>`:''}${checked&&Number.isFinite(checked.getTime())?`<small>最近查询 ${h(checked.toLocaleTimeString('zh-CN'))}</small>`:''}`;
    host.querySelector('[data-ko="refresh"]').disabled=state.loading||!transport;
    host.querySelector('[data-ko="connect"]').hidden=!a?.canConnect||a.connected===true;
    host.querySelector('[data-ko="disconnect"]').hidden=!a?.connected||a.mode!=='web_oauth';
  }
  function quote(model,durations){
    if(options.references.length&&model!==omniModel)return {known:false,credits:null,reason:'含参考图的任务仅支持 3.0 Omni。'};
    try{return priced(model,durations);}catch{return {known:false,credits:null,reason:'这组参数暂无可用报价'};}
  }
  function durationValid(){return durationsForBoard().every(n=>Number.isInteger(n)&&n>=3&&n<=maxShotSeconds(options.model));}
  function availableBalance(){const a=state.account;return !state.error&&a?.connected&&Number.isFinite(a.balance)?a.balance:null;}
  function renderCosts(){
    if(!active())return;
    const durations=durationsForBoard(),sampleSeconds=durationAt(options.sampleIndex);
    const q=quote(options.model,[sampleSeconds]),full=quote(options.model,durations),balance=availableBalance();
    const show=q=>q.known?estimateText(q.credits):q.reason==='含参考图的任务仅支持 3.0 Omni。'?'不支持参考图':'待核价';
    const remaining=q=>balance===null||!q.known?'':balance<q.credits?' · 余额不足':` · 预计剩 ${money(balance-q.credits)}`;
    const rows=models.map(m=>{
      const single=quote(m.id,[sampleSeconds]),episode=quote(m.id,durations),source=single.source||m.source;
      const safe=(single.known||episode.known)&&typeof source==='string'&&source.startsWith('https://');
      return `<tr${m.id===options.model?' class="ko-current"':''}><th scope="row">${h(m.label)}${m.id===options.model?' <small>已选</small>':''}</th><td>${show(single)}</td><td>${show(episode)}</td><td>${safe?`<a href="${h(source)}" rel="noopener noreferrer" target="_blank">计价说明</a>`:'—'}</td></tr>`;
    }).join('');
    const verifiedOn=models.find(m=>m.id===options.model)?.verifiedOn;
    el('koCosts').innerHTML=`<h3>生成前估算</h3><small>9:16 竖屏，每镜一条 · 可灵 4.0 按标准 SDR 估算${(q.known||full.known)&&verifiedOn?' · 价格核对日期 '+h(verifiedOn):''}</small><div class="ko-comparison"><table><thead><tr><th>模型</th><th>样片 · 1 镜</th><th>整集 · ${p.shots.length} 镜</th><th>来源</th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="ko-totals"><span>样片（镜头 ${options.sampleIndex+1}，${sampleSeconds} 秒） <strong>${show(q)}</strong>${remaining(q)}</span><span>整集 <strong>${show(full)}</strong>${remaining(full)}</span><span>重做该样片镜头 <strong>${show(q)}</strong></span></div>
      <small>${!q.known?h(q.reason||'当前参数待核价。'):durationValid()?'整集估算含样片镜头。已通过的样片会复用，生成剩余镜头前再核价。':'请填写支持的单镜时长。'} 查看估算免费，实际以可灵结算为准。</small>`;
  }
  async function refresh(){
    if(!active()||state.loading)return;
    if(!transport){state.account={connected:false,canConnect:false};renderAccount();return;}
    state.loading=true;state.error='';renderAccount();renderJobs();
    try{
      const account=await transport('account',{});
      if(!active())return;
      state.account=account;state.checkedAt=account.checkedAt||new Date().toISOString();
      if(!state.settingsRestored&&Array.isArray(account.models)&&account.models.length&&!usableModel()){
        const supported=models.find(m=>account.models.some(a=>(typeof a==='string'?a:a.model||a.id)===m.id));
        if(supported){options.model=supported.id;el('koModel').value=options.model;}
      }
      setAccountOptions();
    }catch(e){if(!active())return;state.account=null;setAccountOptions();state.error=explain(e,'暂时无法读取可灵余额，请稍后刷新。');state.checkedAt=new Date().toISOString();}
    finally{state.loading=false;if(active()){renderAccount();renderCosts();renderJobs();}}
    if(active())await refreshJobs();
  }
  function closePopup(){
    clearInterval(watchPopup);watchPopup=null;
    if(popup&&!popup.closed){try{popup.close();}catch{/* User may already have closed it. */}}
    popup=null;window.removeEventListener('message',receiveOAuth);
  }
  async function receiveOAuth(event){
    if(!active()||event.origin!==location.origin||event.source!==popup||event.data?.type!=='dramago:kling-oauth')return;
    const {code,state:oauthState,error}=event.data;closePopup();
    if(error||typeof code!=='string'||typeof oauthState!=='string'){message('可灵账号授权未完成。');return;}
    try{await transport('connect-complete',{code,state:oauthState});if(active())await refresh();}
    catch(err){if(active())message(err.message||'连接未完成，请重试。');}
  }
  async function connect(){
    closePopup();popup=window.open('about:blank','_blank','popup,width=570,height=740');
    if(!popup){message('浏览器拦截了授权窗口。允许此网站打开弹窗后，再点一次连接。');return;}
    try{
      const result=await transport('connect',{});
      if(!active()){closePopup();return;}
      if(!result.url){closePopup();message(result.instructions||'此环境暂时无法连接可灵。');return;}
      const url=new URL(result.url);
      if(url.protocol!=='https:'||url.username||url.password)throw new Error('可灵授权地址无效。');
      window.addEventListener('message',receiveOAuth);popup.location.replace(url.href);
      watchPopup=setInterval(()=>{if(popup?.closed){closePopup();}},1000);
    }catch(e){closePopup();throw e;}
  }
  function message(text){if(active())el('koMessage').textContent=text;}
  function updateApproval(){if(active()){state.confirmation=null;renderJobs();renderConfirmation();}}
  function dispose(){disposed=true;clearTimeout(poll);closePopup();if(media)URL.revokeObjectURL(media.url);host=null;}
  const labels={draft:'等待生成样片',sample_running:'样片制作中',sample_review:'样片待审看',episode_running:'整集制作中',complete:'整集已完成',attention:'需要检查制作任务'};
  const itemStatus={pending:'排队中',queued:'排队中',running:'生成中',submitted:'已提交',succeeded:'已完成',complete:'已完成',completed:'已完成',failed:'生成失败',unknown:'结果待确认',attention:'结果待确认',skipped:'未提交',reserved:'排队中',ready:'已完成',idle:'待生成'};
  const renderButton=(action,label,disabled=false,attrs='')=>`<button type="button" class="secondary-button" data-ko="${action}" ${disabled?'disabled':''} ${attrs}>${label}</button>`;
  function matchRecord(j){return j && (j.source?.versionId||j.versionId||j.sourceVersionId)===p.version.id&&(!j.source?.workId||j.source.workId===p.workId);}
  function bindJob(j){state.job=j;state.jobId=j?.id||null;if(j||state.account?.connected)rememberJob(state.jobId);}
  function shotsForPlan(){return p.shots.map((prompt,i)=>({id:'H'+String(i+1).padStart(2,'0'),prompt,duration:durationAt(i),model:options.model,resolution:options.resolution,audio:options.audio}));}
  function referenceIds(j){return j?.referenceIds||j?.references?.map(r=>r.id)||[];}
  function refsAvailable(){
    return !options.references.length||(options.model===omniModel&&(!state.account?.connected||
      Array.isArray(state.account.referenceModels)&&state.account.referenceModels.includes(omniModel)));
  }
  function renderReferences(){
    el('koReferenceList').innerHTML=options.references.map((r,i)=>`<li><span>${h(r.name)}</span><button type="button" data-ko="remove-ref" data-index="${i}" class="text-button">移除</button></li>`).join('');
  }
  function addReferences(files){
    if(state.busy)return;
    const list=Array.from(files||[]);
    if(options.references.length+list.length>4)throw new Error('参考图最多 4 张。');
    for(const f of list){
      if(!f.size||f.size>4*1024*1024||!['image/jpeg','image/png'].includes(f.type))throw new Error('请选择 4 MB 以内的 PNG 或 JPG 参考图。');
    }
    options.references.push(...list.map(file=>({file,name:file.name})));state.confirmation=null;
    renderReferences();renderCosts();renderJobs();renderConfirmation();
  }
  function matchesSettings(j){
    if(!j||!matchRecord(j)||!Array.isArray(j.shots)||j.shots.length!==p.shots.length)return false;
    if((j.productionNotes||'')!==options.notes.trim()||options.references.some(r=>!r.id)||
      JSON.stringify(referenceIds(j))!==JSON.stringify(options.references.map(r=>r.id)))return false;
    const plan=shotsForPlan();return j.shots.every((s,i)=>s.prompt===plan[i].prompt&&Number(s.duration)===durationAt(i)&&s.model===options.model&&s.resolution===options.resolution&&s.audio===options.audio)
      && (!(j.sample?.shotId||j.sampleShotId)||(j.sample?.shotId||j.sampleShotId)===plan[options.sampleIndex]?.id);
  }
  function applySettings(j){
    const shot=j?.shots?.[0];if(!shot)return;
    if(models.some(m=>m.id===shot.model))options.model=shot.model;
    if(['720p','1080p'].includes(shot.resolution))options.resolution=shot.resolution;
    options.audio=Boolean(shot.audio);options.duration=shot.duration;
    options.overrides=Object.fromEntries(j.shots.flatMap((s,i)=>s.duration===shot.duration?[]:[[i,s.duration]]));
    for(const node of host.querySelectorAll('[data-ko-duration]'))node.value=options.overrides[node.dataset.koDuration]??'';
    options.sampleIndex=Math.max(0,j.shots.findIndex(s=>s.id===(j.sample?.shotId||j.sampleShotId)));
    options.notes=j.productionNotes||'';options.references=referenceIds(j).map((id,i)=>({id,name:j.references?.find(r=>r.id===id)?.name||'参考图 '+(i+1)}));
    if(host){el('koNotes').value=options.notes;renderReferences();}
    if(host){el('koModel').value=options.model;el('koResolution').value=options.resolution;el('koAudio').value=options.audio?'yes':'no';el('koDuration').value=options.duration;el('koSampleIndex').value=options.sampleIndex;}
    setAccountOptions();
  }
  function schedule(){
    clearTimeout(poll);
    if(active()&&state.job&&['episode_running','sample_running'].includes(state.job.status)){
      poll=setTimeout(()=>{if(active()&&!state.busy)void refreshJobs(state.jobId,false,true);else schedule();},7000);
    }
  }
  async function refreshJobs(target=state.jobId,hydrate=false,polling=false){
    if(!transport||!active())return;
    const turn=++sequence;
    try{
      if(!polling){
        const {projects}=await transport('list',{});
        if(!active()||sequence!==turn)return;
        state.jobs=(projects||[]).filter(matchRecord);
      }
      const id=state.jobs.some(j=>j.id===target)?target:state.jobs[0]?.id;
      const detail=id?(await transport('get',{projectId:id})).project:null;
      if(!active()||sequence!==turn)return;
      if(id&&!matchRecord(detail))throw new Error('任务来源与当前剧本版本不匹配。');
      if(polling&&detail)state.jobs=state.jobs.map(j=>j.id===detail.id?{...j,status:detail.status}:j);
      const changed=state.jobId!==id;
      if(changed || (state.review&&state.review.assetId!==sampleAsset(detail)?.id)){clearPreview();state.review=null;state.confirmation=null;}
      bindJob(detail);if((hydrate||changed||!state.settingsRestored)&&detail){applySettings(detail);state.settingsRestored=true;}
      state.jobError='';
    }catch(e){if(active()&&turn===sequence)state.jobError=explain(e,'未能读取当前账号的制作记录。');}
    finally{if(active()&&turn===sequence){renderCosts();renderJobs();schedule();}}
  }
  function usableModel(){
    const ids=state.account?.models;
    return !Array.isArray(ids)||ids.some(m=>(typeof m==='string'?m:m.model||m.id)===options.model);
  }
  function permitted(names,value){
    const rows=state.account?.modelOptions,audio=names.includes('enable_audio');
    if(audio && options.model==='kling-video-o1' && value!==false)return false;
    const row=Array.isArray(rows)?rows.find(m=>(m.model||m.id)===options.model):null;
    const arg=row?.arguments?.find(a=>names.includes(a.name));
    if(audio && !arg && (row||!state.account?.connected||!Array.isArray(rows))){
      if(nativeSoundModels.has(options.model))return value===true;
      if(options.model==='kling-video-o1')return value===false;
    }
    if(!state.account?.connected||!Array.isArray(rows))return true;
    return !!arg&&(!arg.allowedValues?.length||arg.allowedValues.some(v=>String(v)===String(value)));
  }
  function setAccountOptions(){
    if(!active())return;
    for(const input of host.querySelectorAll('#koDuration,[data-ko-duration]'))input.max=String(maxShotSeconds(options.model));
    const ids=state.account?.connected?state.account.models:null;
    for(const opt of el('koModel').options){
      opt.disabled=Array.isArray(ids)&&!ids.some(v=>(typeof v==='string'?v:v.model||v.id)===opt.value);
      opt.textContent=models.find(m=>m.id===opt.value).label+(opt.disabled?' · 账号未开放':'');
    }
    for(const [key,names] of [['koResolution',['resolution']],['koAudio',['enableAudio','enable_audio']]]){
      const select=el(key);
      for(const opt of select.options)opt.disabled=!permitted(names,key==='koAudio'?opt.value==='yes':opt.value);
      if(select.selectedOptions[0]?.disabled){
        const first=[...select.options].find(o=>!o.disabled);if(first){select.value=first.value;if(key==='koAudio')options.audio=first.value==='yes';else options.resolution=first.value;}
      }
    }
    const row=state.account?.modelOptions?.find(m=>(m.id||m.model)===options.model);
    const seconds=row?.arguments?.find(a=>a.name==='duration')?.allowedValues;
    el('koCapabilities').textContent=state.account?.connected&&Array.isArray(ids)?
      ('可选设置来自当前可灵账号。'+(seconds?.length?'本模型支持的单镜时长：'+seconds.join('、')+' 秒。':'')):'';
  }
  function blocked(kind,credits){
    if(!approved())return '请先保存并确认这版分镜。';
    if(p.shots.length>maxProductionShots)return shotLimitMessage;
    if(state.jobError)return '请先刷新并核对已有制作记录。';
    if(kind==='episode'&&(!state.review||state.review.id!==state.job?.id||state.review.assetId!==sampleAsset(state.job)?.id))return '请先播放并核对当前项目的样片。';
    if(credits===0&&kind==='episode'&&state.job?.shots?.length===1)return '';
    if(!state.account?.connected)return '请先连接当前用户自己的可灵账号。';
    if(state.loading||!state.checkedAt)return '正在核对账号余额。';
    if(!state.account.generationEnabled)return '当前环境尚未开放在线生成。';
    if(!usableModel())return '当前账号暂未开放所选模型。';
    if(!refsAvailable())return '参考图需要当前可灵账号支持 3.0 Omni 多模态生成。';
    if(!durationValid()||!permitted(['aspectRatio','aspect_ratio'],'9:16')||!permitted(['resolution'],options.resolution)||!permitted(['enableAudio','enable_audio'],options.audio)||
      !durationsForBoard().every(n=>permitted(['duration'],n)))return '当前账号的模型不支持这组时长、画幅或声音设置。';
    if(!Number.isFinite(credits))return '该组合暂未核实价格。';
    if(availableBalance()===null)return '当前余额未知，请刷新后再试。';
    if(availableBalance()<credits)return '可灵余额不足。';
    if(!validBudget())return '请填写项目预算上限。';
    const spent=state.job&&matchesSettings(state.job)?projectSpend(state.job):0;
    if(spent+credits>Number(options.budget))return '这次生成将超出项目预算。';
    return '';
  }
  function hasCommittedCredits(j){return Number.isFinite(j?.creditsCommitted)&&j.creditsCommitted>=0;}
  function projectSpend(j){
    if(hasCommittedCredits(j))return j.creditsCommitted;
    // Older services do not separate settlements from pending reservations.
    return Math.max(Number(j?.creditsAuthorized)||0,Number(j?.creditsConsumed)||0);
  }
  function sampleAsset(j){return (j?.assets||[]).find(a=>a.id===j.sample?.assetId);}
  function renderJobs(){
    if(!active())return;
    const j=state.job,current=matchesSettings(j),single=quote(options.model,[durationAt(options.sampleIndex)]),cost=single.known?single.credits:null;
    const stage=j?.status, ready=approved(),canSample=!j||!current||stage==='draft',whySample=blocked('sample',cost);
    const recorded=state.jobs.length?`<label>本版制作记录<select id="koJobChoice">${state.jobs.map(job=>`<option value="${h(job.id)}"${job.id===j?.id?' selected':''}>${h(job.title||'制作项目')} · ${h(labels[job.status]||'制作中')} · ${h(String(job.id).slice(-5))}</option>`).join('')}</select></label>`:'';
    const assets=(j?.assets||[]).map(a=>`<li><span>${h(a.filename||a.kind||'制作素材')}</span>${String(a.contentType||a.type||'').startsWith('video/')?renderButton('watch','播放',state.busy,`data-asset="${h(a.id)}"`):''}${renderButton('download','下载',state.busy,`data-asset="${h(a.id)}"`)}</li>`).join('');
    const shotRows=(j?.shots||[]).map((s,i)=>{const status=s.status||'idle',canRedo=['sample_review','complete','attention'].includes(stage)&&current&&(j.episodeApproved||s.id===j.sample?.shotId)&&['succeeded','failed'].includes(status);
      return `<li><span>镜头 ${i+1} <small>${h(itemStatus[status]||status)}</small></span>${canRedo?renderButton('redo','重做这一镜',state.busy||!ready,`data-shot="${h(s.id)}"`):''}</li>`;}).join('');
    let warning=state.jobError||(!j||canSample?whySample:(!ready?'请先确认分镜。':''));
    const sample=sampleAsset(j);
    const needsCreate=(options.references.length>0||options.notes.trim()||j&&!current)&&!current;
    if(needsCreate)warning=!approved()?'请先确认分镜。':!refsAvailable()?'当前账号或所选模型不支持参考图生成。':'保存到私人制作项目不会消耗灵感值。';
    el('koJobs').innerHTML=`${recorded}${j?`<p>本项目累计已授权 ${Number.isFinite(j.creditsAuthorized)?money(j.creditsAuthorized):'暂未返回'}。可灵报告实际用量 ${Number.isFinite(j.creditsConsumed)?money(j.creditsConsumed):'暂未返回'}。<br>${hasCommittedCredits(j)?'当前占用预算（已结算与待结算合计）':'当前按历史用量估算预算占用'} ${money(projectSpend(j))}。</p>`:''}<div class="production-actions">${needsCreate?
      renderButton('create',j?'用修改后的设置创建新项目':'保存参考并创建制作项目',state.busy||!approved()||!transport||!refsAvailable()):
      canSample?renderButton('sample','生成样片',state.busy||!!whySample):''}
      ${stage==='sample_review'&&current?renderButton('episode','认可样片，准备生成整集',state.busy||!ready||state.review?.id!==j.id):''}
      ${j||state.jobError?renderButton('progress','刷新制作进度',state.busy):''}</div>${warning?`<small>${h(warning)}</small>`:''}
      ${!j&&!needsCreate&&ready&&!warning?'<small>首次核价时会把剧本和分镜保存到你的 DramaGo 制作项目。确认费用后才交给可灵。</small>':''}
      ${j?`<h3>${h(labels[stage]||stage)}</h3>${stage==='sample_review'&&sample?`<p>${renderButton('watch','审看在线样片',state.busy,`data-asset="${h(sample.id)}"`)}</p>`:''}
      <ul class="ko-items">${shotRows}</ul>${assets?`<h3>成片与物料</h3><ul class="ko-items">${assets}</ul>`:''}`:''}`;
  }
  function renderConfirmation(){
    if(!active())return;
    const c=state.confirmation,box=el('koConfirmation');box.innerHTML='';
    if(!c)return;
    if(c.kind==='episode'&&c.credits===0){
      box.innerHTML=`<section class="ko-confirm"><h3>确认合成整集</h3><p>这集复用已审看的样片，预计新增 0 灵感值。合成后可以下载成片和物料包。</p><div class="production-actions">${renderButton('commit','确认免费合成',state.busy)}${renderButton('cancel','取消',state.busy)}</div></section>`;
      return;
    }
    const verb={sample:'生成样片',episode:'生成整集',redo:'重做这一个镜头'}[c.kind];
    box.innerHTML=`<section class="ko-confirm"><h3>确认本次生成费用</h3><p>${h(verb)}预计使用 <strong>${estimateText(c.credits)}</strong>，余额预计从 ${money(availableBalance())} 变为 ${money(availableBalance()-c.credits)}。预算上限 ${money(Number(options.budget))}。</p>
      <p>将把已确认的镜头描述${options.notes?'、制作说明':''}${options.references.length?'和 '+options.references.length+' 张参考图':''}发送给可灵，用当前连接的账号生成。</p><div class="production-actions">${renderButton('commit','确认费用并'+verb,state.busy)}${renderButton('cancel','取消',state.busy)}</div></section>`;
  }
  async function createProject(){
      if(!approved()||!refsAvailable()||!durationValid())throw new Error('请核对分镜、参数和参考图。');
      const shots=shotsForPlan();
      if(shots.length>maxProductionShots)throw new Error(shotLimitMessage);
      if(shots.some(s=>!s.prompt.trim()||s.prompt.length>8192))throw new Error('每镜制作描述须在 1–8192 字内。');
      const refs=[...options.references],notes=options.notes.trim(),sampleShotId=shots[options.sampleIndex].id;
      for(const r of refs){
        if(r.id)continue;
        const data=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(',')[1]);reader.onerror=()=>reject(new Error('无法读取这张参考图。'));reader.readAsDataURL(r.file);});
        if(!active())return;
        const uploaded=await transport('reference',{name:r.name,mime:r.file.type,data});if(!active())return;
        if(!uploaded?.id)throw new Error('参考图未保存，请稍后重试。');r.id=uploaded.id;delete r.file;
      }
      const referenceIds=refs.map(r=>r.id);
      const key=JSON.stringify([p.workId,p.version.id,p.board.revision,shots,sampleShotId,notes,referenceIds]);
      const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key)));
      const requestId='plan_'+Array.from(digest,n=>n.toString(16).padStart(2,'0')).join('').slice(0,40);
      const result=await transport('create',{requestId,title:p.version.title,source:{text:p.version.content,versionId:p.version.id,workId:p.workId,boardRevision:p.board.revision,sourceHash:p.version.content_hash},shots,sampleShotId,referenceIds,productionNotes:notes});
      if(!active())return;
      if(!matchRecord(result.project))throw new Error('返回的项目未绑定到当前剧本。');
      bindJob(result.project);state.settingsRestored=true;state.jobs=[result.project,...state.jobs.filter(x=>x.id!==result.project.id)];
  }
  async function prepare(kind,shotId){
    if(!approved())return;
    if(kind==='sample'&&!matchesSettings(state.job)){
      if(options.references.length||options.notes.trim())throw new Error('请先保存参考并创建制作项目。');
      const q=quote(options.model,[durationAt(options.sampleIndex)]),why=blocked(kind,q.known?q.credits:null);
      if(why)throw new Error(why);
      await createProject();
    }
    if(!matchesSettings(state.job))throw new Error('当前制作配置与这次任务不同。');
    const id=state.job.id;
    const result=await transport('quote',{projectId:id,kind,...(shotId?{shotId}:{})});
    if(!active()||state.job?.id!==id)return;
    const cost=result.quote?.known?result.quote.credits:null;
    const why=blocked(kind,cost);if(why)throw new Error(why);
    state.confirmation={kind,shotId,id,credits:cost,requestId:crypto.randomUUID()};
  }
  async function commit(){
    const c=state.confirmation;if(!c)return;
    const why=blocked(c.kind,c.credits);if(why)throw new Error(why);
    if(!matchesSettings(state.job)||state.job.id!==c.id)throw new Error('项目已变化，请重新核对费用。');
    state.confirmation=null;renderConfirmation();
    try{
      const budget=c.credits===0&&c.kind==='episode'?{}:{projectBudget:Number(options.budget)};
      await transport(c.kind,{projectId:c.id,requestId:c.requestId,maxCredits:c.credits,...budget,approved:true,...(c.shotId?{shotId:c.shotId}:{})});
      if(active())message('已提交。可以关闭网页，再从这部作品查看进度。');
    }catch(error){if(active())message(explain(error,'提交结果暂未确认。')+' 请先查看制作记录。');}
    if(active())await refresh();
  }
  function clearPreview(){
    if(media){URL.revokeObjectURL(media.url);media=null;}
    const box=host?.querySelector('#koPlayback');if(box)box.replaceChildren();
  }
  async function fileAction(action,id){
    const j=state.job,asset=j?.assets?.find(a=>a.id===id);if(!asset)return;
    const response=await transport('download',{projectId:j.id,assetId:id});
    if(!active()||state.job?.id!==j.id)return;
    if(!(response instanceof Blob)||!response.size)throw new Error('文件暂时无法读取。');
    if(action==='download'){
      const a=document.createElement('a');a.href=URL.createObjectURL(response);a.download=(asset.filename||'DramaGo 素材').replace(/[\\/\u0000-\u001f]/gu,'_');a.click();setTimeout(()=>URL.revokeObjectURL(a.href),1500);return;
    }
    clearPreview();media={id,url:URL.createObjectURL(response)};
    const player=document.createElement('video');player.controls=true;player.playsInline=true;player.src=media.url;player.preload='metadata';
    if(sampleAsset(j)?.id===id){
      player.ontimeupdate=()=>{if(active()&&state.job?.id===j.id&&player.currentTime>0&&state.review?.id!==j.id){state.review={id:j.id,assetId:id};renderJobs();}};
    }
    player.onerror=()=>message('浏览器暂时无法播放这份文件，可下载后查看。');
    el('koPlayback').replaceChildren(player);player.scrollIntoView({block:'nearest'});
  }
  async function onClick(e){
    const button=e.target.closest('button[data-ko]');if(!button||!host.contains(button)||state.busy||button.disabled)return;
    const action=button.dataset.ko;state.busy=true;button.disabled=true;
    try{
      if(action==='create')await createProject();
      else if(action==='remove-ref'){options.references.splice(Number(button.dataset.index),1);state.confirmation=null;renderReferences();renderCosts();}
      else if(action==='refresh')await refresh();
      else if(action==='progress')await refreshJobs();
      else if(action==='connect')await connect();
      else if(action==='disconnect'){
        if(window.confirm('解除当前 DramaGo 用户与可灵账号的连接？')){
          await transport('disconnect',{});if(active()){clearPreview();state.confirmation=null;await refresh();}
        }
      }else if(['sample','episode','redo'].includes(action))await prepare(action,button.dataset.shot);
      else if(action==='commit')await commit();
      else if(action==='cancel')state.confirmation=null;
      else if(action==='watch'||action==='download')await fileAction(action,button.dataset.asset);
    }catch(error){if(active())message(explain(error,'操作未完成，请刷新记录后重试。'));}
    finally{state.busy=false;if(active()){renderAccount();renderJobs();renderConfirmation();schedule();if(button.isConnected)button.disabled=false;}}
  }
  return {mount,updateApproval,dispose};
}
