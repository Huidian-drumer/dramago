(function(){
  'use strict';
  const config=Object.freeze(window.__DRAMAGO_TENCENT_CONFIG__||{});
  // Only the independently packaged Web runtime has room for the 180-second
  // provider window plus identity/claim/finalization. Unknown profiles retain
  // the EdgeOne limit; this setting does not enable paid execution or BYOK.
  const executionTimeoutMs=config.transportProfile==='web_function'?330000:120000;
  if(!window.cloudbase||!config.envId||!config.functionName)return;
  const app=window.cloudbase.init({env:config.envId,region:config.region||'ap-shanghai'});
  const auth=app.auth();
  let verificationInfo=null,verificationEmail='',sendBusy=false,verifyBusy=false,cooldownUntil=0,csrfToken='';
  let authEpoch=0,logoutPending=false;
  let lastVerifiedSession=null,lastVerifiedSdkUser=null;
  const SESSION_LOCK='dramago_gate_d_cloud_session';
  const AUTH_CHANNEL='dramago_gate_d_auth_v1';
  const authChannel=typeof BroadcastChannel==='function'?new BroadcastChannel(AUTH_CHANNEL):null;

  const signedOutState=()=>({authenticated:false,mode:'cloudbase_email',csrf_token:null,real_ai_enabled:false,ai_execution_mode:'disabled',access_allowed:false});
  const degradedState=()=>({...lastVerifiedSession,...(!lastVerifiedSession?signedOutState():{}),csrf_token:null,session_degraded:true,session_error:'AUTH_TEMPORARILY_UNAVAILABLE'});
  function notifyAuth(type){
    authEpoch++;
    if(type==='logout'){lastVerifiedSession=null;lastVerifiedSdkUser=null;verificationInfo=null;verificationEmail='';}
    const detail={type,at:Date.now()};
    window.dispatchEvent(new CustomEvent('dramago:auth-changed',{detail}));
    authChannel?.postMessage(detail);
  }
  authChannel?.addEventListener('message',event=>{
    if(!['login','logout'].includes(event.data?.type))return;
    authEpoch++;
    verificationInfo=null;verificationEmail='';
    if(event.data.type==='logout')csrfToken='';
    lastVerifiedSession=null;lastVerifiedSdkUser=null;
    window.dispatchEvent(new CustomEvent('dramago:auth-changed',{detail:{type:event.data.type,remote:true,at:event.data.at}}));
  });

  const parseResult=response=>{
    let value=response?.result??response;
    if(typeof value==='string'){try{value=JSON.parse(value);}catch{/* Keep opaque failures opaque. */}}
    if(!value||value.ok===false){const code=String(value?.error||response?.code||'CLOUD_REQUEST_FAILED');throw Object.assign(new Error(code),{code});}
    return value;
  };
  async function accessToken(){
    const value=await auth.getAccessToken();
    const token=typeof value==='string'?value:value?.accessToken||value?.access_token;
    if(typeof token!=='string'||token.length<20)throw Object.assign(new Error('AUTH_REQUIRED'),{code:'AUTH_REQUIRED'});
    return token;
  }
  async function bridge(path,body={},needsCsrf=true,temporaryKey,asMedia=false){
    const epoch=authEpoch;
    const token=await accessToken(),headers={'content-type':'application/json',authorization:`Bearer ${token}`};
    if(epoch!==authEpoch)throw Object.assign(new Error('AUTH_SESSION_CHANGED'),{code:'AUTH_SESSION_CHANGED'});
    if(temporaryKey!==undefined)headers['x-dramago-provider-key']=temporaryKey;
    if(needsCsrf){if(!csrfToken)throw Object.assign(new Error('CSRF_REQUIRED'),{code:'CSRF_REQUIRED'});headers['x-dramago-csrf']=csrfToken;}
    const response=await fetch(path,{method:'POST',headers,body:JSON.stringify(body),credentials:'same-origin',redirect:'error',signal:AbortSignal.timeout(asMedia?330000:['/api/execute','/api/provider'].includes(path)?executionTimeoutMs:path==='/api/feedback'?90000:30000)});
    if(asMedia && response.ok){
      const blob=await response.blob();
      if(epoch!==authEpoch)throw Object.assign(new Error('AUTH_SESSION_CHANGED'),{code:'AUTH_SESSION_CHANGED'});
      return blob;
    }
    let value;try{value=await response.json();}catch{throw Object.assign(new Error('CLOUD_REQUEST_FAILED'),{code:'CLOUD_REQUEST_FAILED'});}
    if(epoch!==authEpoch)throw Object.assign(new Error('AUTH_SESSION_CHANGED'),{code:'AUTH_SESSION_CHANGED'});
    if(!response.ok||value?.ok===false){const code=String(value?.error||'CLOUD_REQUEST_FAILED');throw Object.assign(new Error(code),{code,diagnostics:value?.diagnostics||null});}
    return value;
  }
  async function withSessionLock(task){
    if(navigator.locks?.request)return navigator.locks.request(SESSION_LOCK,{mode:'exclusive'},task);
    return task();
  }
  async function session(rotate=false){
    return withSessionLock(async()=>{
      const epoch=authEpoch;
      if(logoutPending)return signedOutState();
      let state;try{state=await auth.getLoginState();}catch{csrfToken='';return degradedState();}
      if(epoch!==authEpoch||logoutPending)return signedOutState();
      if(!state){csrfToken='';lastVerifiedSession=null;lastVerifiedSdkUser=null;return signedOutState();}
      const sdkUser=typeof state.user?.uid==='string'?state.user.uid:null;
      if(lastVerifiedSession&&sdkUser!==lastVerifiedSdkUser){lastVerifiedSession=null;lastVerifiedSdkUser=null;}
      try{const result=await bridge('/api/session',{rotate_csrf:rotate===true},false);if(epoch!==authEpoch||logoutPending)return signedOutState();csrfToken=String(result.csrf_token||'');lastVerifiedSdkUser=sdkUser;lastVerifiedSession={...result,session_degraded:false};return lastVerifiedSession;}
      catch(error){
        if(epoch!==authEpoch||logoutPending)return signedOutState();
        // A stale tab must not keep presenting an authenticated UI after the
        // server rejects its identity. Other cloud failures remain degraded,
        // while local writing stays available.
        if(['AUTH_INVALID','AUTH_REQUIRED'].includes(error?.code)){
          await auth.signOut().catch(()=>{});csrfToken='';notifyAuth('logout');return signedOutState();
        }
        csrfToken='';return degradedState();
      }
    });
  }
  function safeError(error){
    const raw=String(error?.code||'CLOUDBASE_AUTH_FAILED');
    const code=/^[A-Za-z0-9_.:-]{1,100}$/u.test(raw)?raw:'CLOUDBASE_AUTH_FAILED';
    return{code,message:code};
  }
  let loginPending=null;
  function loginDialog(){
    if(loginPending)return loginPending;
    loginPending=new Promise((resolve,reject)=>{
      const previousFocus=document.activeElement;
      const layer=document.getElementById('modalLayer');layer.hidden=false;layer.replaceChildren();
      const shell=document.querySelector('.app-shell');if(shell)shell.inert=true;
      const box=document.createElement('section');box.className='modal auth-modal';box.dataset.focusManaged='true';box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');box.setAttribute('aria-labelledby','cloudbaseLoginTitle');box.setAttribute('aria-describedby','cloudbaseLoginDescription');
      box.innerHTML = `
        <div class="modal-top auth-top">
          <span class="auth-brand">开戏 <b>DramaGo</b></span>
          <h2 id="cloudbaseLoginTitle">邮箱验证码登录</h2>
          <p id="cloudbaseLoginDescription">已有账号直接登录，首次验证会创建你的账号。</p>
        </div>
        <form class="modal-form auth-form" novalidate>
          <div class="auth-fields">
            <label class="settings-field" data-email-step>邮箱
              <input type="email" autocomplete="email" autocapitalize="none" spellcheck="false" required placeholder="name@example.com" enterkeyhint="send" aria-describedby="authStatus">
            </label>
            <div data-code-step hidden>
              <div class="auth-address"><span>验证码已发至 <strong></strong></span><button class="text-button" type="button" data-change-email>更换邮箱</button></div>
              <label class="settings-field">六位验证码
                <input type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]{6}" enterkeyhint="go" placeholder="000000" aria-describedby="authStatus">
              </label>
              <div class="auth-resend"><span>没收到？请查看垃圾邮件。</span><button class="text-button" type="button" data-resend>重新发送</button></div>
            </div>
            <p id="authStatus" class="form-status" role="status" aria-live="polite"></p>
            <details class="form-diagnostics" hidden><summary>查看问题详情</summary><code></code></details>
          </div>
          <footer class="modal-actions auth-actions"><button type="button" class="text-button" data-cancel>取消</button><button type="submit" class="primary-button">发送验证码</button></footer>
        </form>`;
      const form=box.querySelector('form'), submit=box.querySelector('[type="submit"]');
      const emailStep=box.querySelector('[data-email-step]'), codeStep=box.querySelector('[data-code-step]');
      const email=emailStep.querySelector('input'), code=codeStep.querySelector('input');
      const changeEmail=box.querySelector('[data-change-email]'),resend=box.querySelector('[data-resend]'),cancel=box.querySelector('[data-cancel]');
      const title=box.querySelector('h2'),description=box.querySelector('#cloudbaseLoginDescription'),address=box.querySelector('.auth-address strong');
      const status=box.querySelector('.form-status'),diagnostics=box.querySelector('.form-diagnostics'),diagnosticCode=diagnostics.querySelector('code');
      email.value=verificationEmail;
      layer.append(box);
      let timer=null,closed=false;
      const setStatus=(text,error=false,detail=null)=>{
        if(closed)return;
        status.textContent=text;status.dataset.tone=error?'error':'info';
        diagnostics.hidden=!detail;diagnostics.open=false;diagnosticCode.textContent=detail||'';
      };
      const sentToCurrentEmail=()=>Boolean(verificationInfo&&email.value.trim()===verificationEmail);
      const refreshControls=()=>{
        if(closed)return;
        clearTimeout(timer);
        const left=Math.max(0,Math.ceil((cooldownUntil-Date.now())/1000));
        const checking=sentToCurrentEmail();
        const enteringCode=checking&&codeStep.hidden;
        emailStep.hidden=checking;codeStep.hidden=!checking;
        email.disabled=checking||sendBusy;code.disabled=!checking||verifyBusy||sendBusy;
        changeEmail.disabled=sendBusy||verifyBusy;cancel.disabled=verifyBusy;
        resend.disabled=sendBusy||verifyBusy||left>0;
        resend.textContent=sendBusy?'正在发送…':left?`${left} 秒后可重发`:'重新发送';
        address.textContent=checking?verificationEmail:'';
        title.textContent=checking?(verificationInfo.is_user?'输入邮箱验证码':'验证邮箱并注册'):'邮箱验证码登录';
        description.textContent=checking?'打开最新一封邮件，输入里面的六位数字。':'已有账号直接登录，首次验证会创建你的账号。';
        submit.disabled=sendBusy||verifyBusy||(!checking&&left>0);
        submit.textContent=checking?(verifyBusy?'正在验证…':verificationInfo.is_user?'验证并登录':'注册并进入工作台')
          :sendBusy?'正在发送…':left?`${left} 秒后可发送`:'发送验证码';
        box.setAttribute('aria-busy',String(sendBusy||verifyBusy));
        if(enteringCode&&!code.disabled)code.focus();
        if(left||sendBusy)timer=setTimeout(refreshControls,1000);
      };
      const finish=state=>{
        if(closed||verifyBusy)return;closed=true;clearTimeout(timer);code.value='';
        document.removeEventListener('keydown',keyboard,true);
        if(layer.contains(box)){layer.hidden=true;layer.replaceChildren();}
        if(shell)shell.inert=[...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].some(dialog=>dialog.getClientRects().length&&!dialog.closest('[hidden]'));
        if(previousFocus instanceof HTMLElement&&previousFocus.isConnected)previousFocus.focus({preventScroll:true});
        if(state)resolve(state);
        else reject(Object.assign(new Error('已取消登录；正文、草稿、选区和创作要求均已保留。'),{code:'AUTH_REQUIRED'}));
      };
      const keyboard=event=>{
        if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();finish(null);}
        else if(event.key==='Tab'){
          const controls=[...box.querySelectorAll('button,input,summary')].filter(element=>!element.disabled&&element.getClientRects().length);
          if(!box.contains(document.activeElement)||(event.shiftKey?document.activeElement===controls[0]:document.activeElement===controls.at(-1))){
            event.preventDefault();(event.shiftKey?controls.at(-1):controls[0])?.focus();
          }
          event.stopImmediatePropagation();
        }else if((event.ctrlKey||event.metaKey)&&['Enter','s'].includes(event.key)){
          event.preventDefault();event.stopImmediatePropagation();
        }
      };
      document.addEventListener('keydown',keyboard,true);
      email.addEventListener('input',()=>{
        email.removeAttribute('aria-invalid');code.removeAttribute('aria-invalid');
        if(verificationInfo&&email.value.trim()!==verificationEmail){code.value='';setStatus('邮箱已更改，请向当前邮箱发送新的验证码。');}
        refreshControls();
      });
      code.addEventListener('input',()=>code.removeAttribute('aria-invalid'));
      changeEmail.onclick=()=>{
        if(sendBusy||verifyBusy)return;
        verificationInfo=null;verificationEmail='';code.value='';code.removeAttribute('aria-invalid');
        setStatus('');refreshControls();email.focus();email.select();
      };
      async function sendCode(){
        const value=email.value.trim();
        if(sendBusy||verifyBusy||Date.now()<cooldownUntil)return;
        if(!/^\S+@\S+\.\S+$/u.test(value)){email.setAttribute('aria-invalid','true');setStatus('请输入有效邮箱。',true);email.focus();return;}
        const epoch=authEpoch;
        if(value!==verificationEmail)verificationInfo=null;
        verificationEmail=value;sendBusy=true;refreshControls();setStatus('正在发送验证码…');
        try{
          const challenge=await auth.getVerification({email:value});
          if(epoch!==authEpoch)return;
          cooldownUntil=Date.now()+60000;verificationInfo=challenge;
          if(!closed){code.value='';code.removeAttribute('aria-invalid');setStatus('');}
        }catch(error){
          setStatus('发送失败，请检查邮箱和网络后重试。',true,safeError(error).code);
        }finally{
          sendBusy=false;refreshControls();
          if(!closed)(sentToCurrentEmail()?code:email).focus();
        }
      }
      async function verifyCode(){
        const value=email.value.trim(),otp=code.value.trim();
        if(verifyBusy)return;
        if(!sentToCurrentEmail()){setStatus('请先向当前邮箱发送验证码。',true);email.focus();return;}
        if(!/^\d{6}$/u.test(otp)){code.setAttribute('aria-invalid','true');setStatus('请输入六位验证码。',true);code.focus();return;}
        verifyBusy=true;refreshControls();setStatus('正在验证邮箱…');
        authEpoch++;
        try{
          if(verificationInfo.is_user)await auth.signInWithEmail({verificationInfo,verificationCode:otp,email:value});
          else{
            const checked=await auth.verify({verification_id:verificationInfo.verification_id,verification_code:otp});
            await auth.signUp({email:value,verification_code:otp,verification_token:checked.verification_token,name:'开戏创作者'});
          }
          const state=await session(true);
          if(!state.authenticated)throw Object.assign(new Error('SESSION_NOT_ESTABLISHED'),{code:'SESSION_NOT_ESTABLISHED'});
          verificationInfo=null;verificationEmail='';code.value='';
          notifyAuth('login');verifyBusy=false;finish(state);
        }catch(error){
          code.setAttribute('aria-invalid','true');setStatus('验证未通过，请核对最新验证码后重试。',true,safeError(error).code);
        }finally{verifyBusy=false;refreshControls();if(!closed)code.focus();}
      }
      resend.onclick=sendCode;
      form.onsubmit=event=>{
        event.preventDefault();
        if(!submit.disabled)(sentToCurrentEmail()?verifyCode():sendCode());
      };
      cancel.onclick=()=>finish(null);
      refreshControls();
      (sentToCurrentEmail()?code:email).focus();
    }).finally(()=>{loginPending=null;});
    return loginPending;
  }
  async function http(path,body){
    if(path==='/auth/session')return session();
    if(path==='/auth/logout'){
      authEpoch++;logoutPending=true;
      try{if(csrfToken)await bridge('/api/logout',{},true);}finally{
        try{await auth.signOut();}finally{csrfToken='';verificationInfo=null;verificationEmail='';logoutPending=false;notifyAuth('logout');}
      }
      return signedOutState();
    }
    if(path==='/proxy/authorize')return bridge('/api/authorize',{stages:body.stages,models:body.models,execution_mode:body.execution_mode,confirm_cost:body.confirm_cost===true,confirm_disclosure:body.confirm_disclosure===true,...(body.request_id?{request_id:body.request_id}:{}),scenario:sessionStorage.getItem('dramago_gate_d_scenario')||''});
    if(path==='/api/feedback')return bridge('/api/feedback',body);
    if(path==='/proxy/ai')return bridge('/api/execute',{authorization_id:body.authorization_id,request_id:body.request_id,role:body.role,provider:body.provider,model:body.model,operation:body.brief?.operation,target_scope_type:body.brief?.target_scope?.type,expected_output_kind:body.brief?.operation==='CONTINUE'?'continuation':body.brief?.target_scope?.type==='selection'?'segment':'full'});
    throw Object.assign(new Error('TENCENT_ROUTE_UNAVAILABLE'),{code:'TENCENT_ROUTE_UNAVAILABLE'});
  }
  window.DramaGoCloudAdapter={
    http,
    production:(action,body)=>bridge('/api/production/'+action,body,true,undefined,action==='download'),
    login:loginDialog,
    diagnostics:()=>bridge('/api/inspect'),
    fingerprint:()=>bridge('/api/fingerprint'),
    // Keys are separate from the JSON work payload and never reach CloudBase.
    // Only the deliberately configured Web runtime accepts this header.
    providerPreview:config.providerPreview===true?(body,{temporaryKey}={})=>{
      if(body?.api_key)throw Object.assign(new Error('BYOK_EDGE_PRIVACY_NOT_VERIFIED'),{code:'BYOK_EDGE_PRIVACY_NOT_VERIFIED'});
      if(temporaryKey!==undefined&&(config.transportProfile!=='web_function'||body.execution_mode!=='byok'))throw Object.assign(new Error('BYOK_WEB_ONLY'),{code:'BYOK_WEB_ONLY'});
      return bridge('/api/provider',body,true,temporaryKey);
    }:undefined,
  };
})();
