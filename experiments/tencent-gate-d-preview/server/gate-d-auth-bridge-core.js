import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';

const SAFE_ENV_ID=/^[a-z][a-z0-9-]{2,63}$/u;
const SAFE_FUNCTION=/^[a-zA-Z][a-zA-Z0-9_-]{1,63}$/u;
const SAFE_ROUTES=new Map([
  ['/api/session','fingerprint'],
  ['/api/logout','session'],
  ['/api/fingerprint','fingerprint'],
  ['/api/authorize','authorize'],
  ['/api/execute','execute'],
  ['/api/inspect','inspect'],
  ['/api/feedback','feedback']
]);
const FORBIDDEN_KEYS=new Set([
  'api_key','authorization','authorization_header','candidate','content','creative_brief',
  'generated_segment','key','memory','messages','owner_id','prompt','source','story','token',
  'user_id','uid'
]);
const COOKIE_NAME='__Host-dramago_gate_d_csrf';
const COOKIE_MAX_AGE=7*24*60*60;
const CSRF_TOKEN=/^[A-Za-z0-9_-]{32,128}$/u;
const MAX_BODY_BYTES=32*1024;
const MAX_PROVIDER_BODY_BYTES=512_000;
const MAX_WORKBENCH_AUTHORIZATIONS=512;
const WORKBENCH_AUTHORIZATION_TTL_MS=20*60*1000;
const MAX_FEEDBACK_BODY_BYTES=16*1024;
const MAX_ACCOUNT_AUTHORIZATIONS=8;
const MAX_ACCOUNT_PROVIDER_REQUESTS=2;
const MAX_PROVIDER_REQUESTS=16;
const PREVIEW_HOST=/^dramago-v14-saas-preview-[a-z0-9]{8,20}\.edgeone\.cool$/u;

class BridgeError extends Error{
  constructor(code,status=400){super(code);this.code=code;this.status=status;}
}

function fail(code,status){throw new BridgeError(code,status);}
function sha256(value){return createHash('sha256').update(value).digest('hex');}
function json(value,status=200,headers={}){
  return Response.json(value,{status,headers:{'Cache-Control':'no-store','Pragma':'no-cache',...headers}});
}
function publicDiagnostics(value){
  if(!value||typeof value!=='object')return null;
  const integer=key=>Number.isSafeInteger(value[key])&&value[key]>=0?value[key]:null;
  const result={
    finish_reason:typeof value.finish_reason==='string'?value.finish_reason.slice(0,40):null,
    has_content:value.has_content===true,
    content_length:integer('content_length')??0,
    has_reasoning_content:value.has_reasoning_content===true,
    reasoning_content_length:integer('reasoning_content_length')??0,
    prompt_tokens:integer('prompt_tokens'),completion_tokens:integer('completion_tokens'),reasoning_tokens:integer('reasoning_tokens'),
    failure_stage:typeof value.failure_stage==='string'?value.failure_stage.slice(0,80):null,
    error_code:/^[A-Z][A-Z0-9_]{1,80}$/u.test(value.error_code||'')?value.error_code:null
  };
  if(/^[a-zA-Z0-9_.:-]{1,80}$/u.test(value.upstream_error_code||''))result.upstream_error_code=value.upstream_error_code;
  if(typeof value.retry_after==='string'&&value.retry_after.length<=120&&/^[a-zA-Z0-9,: +\-]+$/u.test(value.retry_after))result.retry_after=value.retry_after;
  if(value.error_body_truncated===true)result.error_body_truncated=true;
  return result;
}
function safeError(error){
  if(error instanceof BridgeError)return json({ok:false,error:error.code},error.status);
  if(/^[A-Z][A-Z0-9_]{1,80}$/u.test(error?.code||'')&&Number.isInteger(error?.status)&&error.status>=400&&error.status<=599){
    return json({ok:false,error:error.code,diagnostics:publicDiagnostics(error.diagnostics)},error.status);
  }
  return json({ok:false,error:'AUTH_BRIDGE_UNAVAILABLE'},502);
}
function parseCookies(header=''){
  return Object.fromEntries(String(header).split(';').map(item=>item.trim()).filter(Boolean).map(item=>{
    const index=item.indexOf('=');return index<0?[item,'']:[item.slice(0,index),decodeURIComponent(item.slice(index+1))];
  }));
}
function csrfCookie(request){
  const value=parseCookies(request.headers.get('cookie'))[COOKIE_NAME]||'';
  return CSRF_TOKEN.test(value)?value:'';
}
function equalSecrets(a,b){
  const first=Buffer.from(String(a||'')),second=Buffer.from(String(b||''));
  return first.length>0&&first.length===second.length&&timingSafeEqual(first,second);
}
function configuredPublicOrigin(value){
  if(value==null||value==='')return null;
  if(typeof value!=='string')throw new Error('INVALID_PUBLIC_ORIGIN');
  let parsed;try{parsed=new URL(value);}catch{throw new Error('INVALID_PUBLIC_ORIGIN');}
  if(parsed.protocol!=='https:'||parsed.hostname.includes('*')||parsed.username||parsed.password||parsed.port||parsed.pathname!=='/'
    ||parsed.search||parsed.hash||parsed.origin!==value)throw new Error('INVALID_PUBLIC_ORIGIN');
  return parsed.origin;
}
function assertOrigin(request,publicOrigin){
  const internal=new URL(request.url),actual=request.headers.get('origin'),publicHost=request.headers.get('x-forwarded-host')||request.headers.get('host');
  let origin;try{origin=new URL(actual);}catch{fail('ORIGIN_REJECTED',403);}
  const directMatch=origin.origin===internal.origin;
  const forwardedMatch=typeof publicHost==='string'&&origin.protocol==='https:'&&origin.host===publicHost;
  // EdgeOne Cloud Functions currently replace request.url/Host with an internal
  // gateway address. Accept only this project's immutable deployment-host shape;
  // this is not a CORS wildcard and still requires browser-enforced same-origin.
  const projectPreviewMatch=origin.protocol==='https:'&&PREVIEW_HOST.test(origin.hostname)&&origin.port==='';
  // Only a trusted server setting may add one exact public origin when the
  // platform rewrites its Host. No wildcard, suffix match or caller setting.
  const projectPublicMatch=publicOrigin!==null&&actual===publicOrigin;
  const fetchSite=request.headers.get('sec-fetch-site');
  if((!directMatch&&!forwardedMatch&&!projectPreviewMatch&&!projectPublicMatch)||fetchSite!=='same-origin')fail('ORIGIN_REJECTED',403);
}
function assertNoSensitiveFields(value,path='body'){
  if(!value||typeof value!=='object')return;
  if(Array.isArray(value)){for(let index=0;index<value.length;index++)assertNoSensitiveFields(value[index],`${path}[${index}]`);return;}
  for(const [key,nested] of Object.entries(value)){
    if(FORBIDDEN_KEYS.has(key.toLowerCase()))fail('CONTENT_OR_SECRET_NOT_ALLOWED',400);
    assertNoSensitiveFields(nested,`${path}.${key}`);
  }
}
function bearer(request){
  const value=request.headers.get('authorization')||'';
  const match=value.match(/^Bearer\s+([^\s]{20,8192})$/u);
  if(!match)fail('AUTH_REQUIRED',401);
  return match[1];
}
async function readBody(request){
  const declared=Number(request.headers.get('content-length')||0);
  if(declared>MAX_BODY_BYTES)fail('REQUEST_TOO_LARGE',413);
  const text=await request.text();
  if(Buffer.byteLength(text)>MAX_BODY_BYTES)fail('REQUEST_TOO_LARGE',413);
  if(!text)return{};
  try{const value=JSON.parse(text);assertNoSensitiveFields(value);return value;}catch(error){
    if(error instanceof BridgeError)throw error;
    fail('INVALID_JSON',400);
  }
}
async function readProviderBody(request){
  const declared=Number(request.headers.get('content-length')||0);
  if(declared>MAX_PROVIDER_BODY_BYTES)fail('REQUEST_TOO_LARGE',413);
  const text=await request.text();
  if(Buffer.byteLength(text)>MAX_PROVIDER_BODY_BYTES)fail('REQUEST_TOO_LARGE',413);
  if(!text)return{};
  try{return JSON.parse(text);}catch{fail('INVALID_JSON',400);}
}
async function readFeedbackBody(request){
  if(Number(request.headers.get('content-length')||0)>MAX_FEEDBACK_BODY_BYTES)fail('REQUEST_TOO_LARGE',413);
  const text=await request.text();
  if(Buffer.byteLength(text)>MAX_FEEDBACK_BODY_BYTES)fail('REQUEST_TOO_LARGE',413);
  let value;try{value=JSON.parse(text);}catch{fail('INVALID_JSON',400);}
  if(!value||typeof value!=='object'||Array.isArray(value))fail('REQUEST_INVALID',400);
  return value;
}
function csrf(request){
  const cookie=csrfCookie(request);
  const header=request.headers.get('x-dramago-csrf');
  if(!equalSecrets(cookie,header))fail('CSRF_REJECTED',403);
}
function csrfSetCookie(value,maxAge=COOKIE_MAX_AGE){
  return `${COOKIE_NAME}=${encodeURIComponent(value)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
}
function unwrap(value){
  let current=value;
  for(let index=0;index<5;index++){
    if(typeof current==='string'){try{current=JSON.parse(current);continue;}catch{return current;}}
    if(!current||typeof current!=='object'||Array.isArray(current))return current;
    const next=current.result??current.Result??current.data??current.response_data??current.Response?.Result;
    if(next===undefined||next===current)return current;
    current=next;
  }
  return current;
}
function cleanAuthorization(body){
  return{
    action:'authorize',
    stages:Array.isArray(body.stages)?body.stages:[],
    models:Array.isArray(body.models)?body.models.map(item=>({role:item?.role,provider:item?.provider,model:item?.model,...(item?.provider==='custom'?{endpoint_hash:item.endpoint_hash}:{})})):[],
    confirm_cost:body.confirm_cost===true,
    confirm_disclosure:body.confirm_disclosure===true,
    scenario:typeof body.scenario==='string'?body.scenario.slice(0,80):''
    ,...(body.execution_mode==='byok'?{execution_mode:'byok'}:{})
    ,...(body.request_id!==undefined?{request_id:body.request_id}:{})
  };
}
function cleanExecution(body){
  return{
    action:'execute',authorization_id:body.authorization_id,request_id:body.request_id,
    role:body.role,provider:body.provider,model:body.model,operation:body.operation,
    target_scope_type:body.target_scope_type,expected_output_kind:body.expected_output_kind
  };
}
function actionPayload(action,body){
  if(action==='authorize')return cleanAuthorization(body);
  if(action==='execute')return cleanExecution(body);
  return{action};
}
function statusForCloudError(code){
  if(code==='AUTH_REQUIRED')return 401;
  if(['PREVIEW_ACCESS_DENIED','AUTHORIZATION_SCOPE_INVALID'].includes(code))return 403;
  if(code==='DUPLICATE_REQUEST')return 409;
  if(['AUTHORIZATION_IDEMPOTENCY_CONFLICT','AUTHORIZATION_EXPIRED','FEEDBACK_IDEMPOTENCY_CONFLICT','FEEDBACK_STATE_INVALID'].includes(code))return 409;
  if(['AUTHORIZATION_ACTIVE_LIMIT','AUTHORIZATION_GLOBAL_LIMIT','AUTHORIZATION_RATE_LIMITED','FEEDBACK_RATE_LIMITED'].includes(code))return 429;
  if(code==='FEEDBACK_NOT_FOUND')return 404;
  return 400;
}

export function createGateDBridge({envId,functionName,fetchImpl=fetch,randomToken=()=>randomBytes(24).toString('base64url'),providerExecute=null,feedbackExecute=null,maxConcurrentAuthRequests=32,publicOrigin=null,providerExecutionMode='preview_mock',paidProviders=[],validateCustomEndpoint=null}={}){
  if(!SAFE_ENV_ID.test(envId||''))throw new Error('INVALID_CLOUDBASE_ENV');
  if(!SAFE_FUNCTION.test(functionName||''))throw new Error('INVALID_CLOUDBASE_FUNCTION');
  publicOrigin=configuredPublicOrigin(publicOrigin);
  const gateway=`https://${envId}.api.tcloudbasegateway.com`;
  if(!['preview_mock','legacy_smoke','paid_smoke','byok'].includes(providerExecutionMode))throw new Error('INVALID_PROVIDER_EXECUTION_MODE');
  const byok=providerExecutionMode==='byok';
  if(byok&&!publicOrigin)throw new Error('PUBLIC_ORIGIN_REQUIRED');
  const workbenchPaid=providerExecutionMode==='paid_smoke'||byok;
  const availableProviders=new Set(paidProviders);
  const customEnabled=byok&&availableProviders.has('custom')&&typeof validateCustomEndpoint==='function';
  if(!customEnabled)availableProviders.delete('custom');
  if(workbenchPaid&&availableProviders.size===0)throw new Error('WORKBENCH_PROVIDER_REQUIRED');
  if(!Number.isInteger(maxConcurrentAuthRequests)||maxConcurrentAuthRequests<1||maxConcurrentAuthRequests>128)throw new Error('INVALID_AUTH_CONCURRENCY_LIMIT');
  // Paid consent is bound to the current process and the signed-in account.
  const paidAuthorizations=new Map();
  const pendingConsentLeases=new Set();
  const pendingAuthorizations=new Map(),activeProviders=new Map();let providerRequests=0,pendingAuthorizationCount=0,authRequests=0;

  function assertProviderMode(body){
    if(workbenchPaid&&body.execution_mode!==providerExecutionMode)fail('EXECUTION_MODE_CHANGED',409);
    if(!workbenchPaid&&body.execution_mode!==undefined&&
       (providerExecutionMode!=='preview_mock'||body.execution_mode!=='preview_mock'))fail('EXECUTION_MODE_CHANGED',409);
  }

  function preparePaidAuthorization(body,subject){
    if(!Array.isArray(body.models)||body.models.length===0||body.models.some(model=>!availableProviders.has(model?.provider)))fail('WORKBENCH_PROVIDER_UNAVAILABLE',409);
    if(body.confirm_cost!==true||body.confirm_disclosure!==true)fail('CONSENT_REQUIRED',403);
    const customEndpoints=new Map(),targets=new Set();
    const models=body.models.map(row=>{
      targets.add(JSON.stringify([row.role,row.provider,row.model]));
      if(row.provider!=='custom'){
        if(['endpoint','url','headers','messages','endpoint_hash'].some(key=>Object.hasOwn(row,key)))fail('CUSTOM_PROXY_FORBIDDEN',400);
        return row;
      }
      if(!customEnabled)fail('WORKBENCH_PROVIDER_UNAVAILABLE',409);
      if(Object.keys(row).some(key=>!['role','provider','model','endpoint'].includes(key)))fail('CUSTOM_PROXY_FORBIDDEN',400);
      if(!['planner','writer','format_repair_1','format_repair_2','validator'].includes(row.role)||typeof row.model!=='string'||!row.model||row.model.length>120||row.model.trim()!==row.model||/[\u0000-\u001f\u007f]/u.test(row.model))fail('AUTHORIZATION_SCOPE_INVALID',403);
      // Syntax validation is local and performs no DNS or network access. Raw
      // endpoints remain only in this account-bound, expiring Web BFF grant.
      const endpoint=validateCustomEndpoint(row.endpoint),route=JSON.stringify([row.role,row.model]);
      if(customEndpoints.has(route))fail('AUTHORIZATION_SCOPE_INVALID',403);
      customEndpoints.set(route,endpoint);
      return{role:row.role,provider:'custom',model:row.model,endpoint_hash:sha256(endpoint)};
    });
    const now=Date.now();
    for(const [id,authorization] of paidAuthorizations)if(authorization.expiresAt<=now)paidAuthorizations.delete(id);
    const known=typeof body.request_id==='string'&&[...paidAuthorizations.values()].some(value=>value.subject===subject&&value.requestId===body.request_id);
    if([...pendingConsentLeases].filter(value=>value.subject===subject).length>=MAX_ACCOUNT_AUTHORIZATIONS)fail('WORKBENCH_AUTHORIZATION_RATE_LIMITED',429);
    if(pendingConsentLeases.size>=MAX_WORKBENCH_AUTHORIZATIONS)fail('WORKBENCH_AUTHORIZATION_LIMIT',503);
    const owned=[...paidAuthorizations.values()].filter(value=>value.subject===subject).length+(pendingAuthorizations.get(subject)||0);
    if(!known&&owned>=MAX_ACCOUNT_AUTHORIZATIONS)fail('WORKBENCH_AUTHORIZATION_RATE_LIMITED',429);
    if(!known&&paidAuthorizations.size+pendingAuthorizationCount>=MAX_WORKBENCH_AUTHORIZATIONS)fail('WORKBENCH_AUTHORIZATION_LIMIT',503);
    if(!known){pendingAuthorizations.set(subject,(pendingAuthorizations.get(subject)||0)+1);pendingAuthorizationCount++;}
    const lease={subject,requestId:body.request_id,revoked:false,customEndpoints,targets,counted:!known};pendingConsentLeases.add(lease);
    return{body:{...body,models},lease};
  }
  function releaseAuthorization(subject,lease){
    if(lease.counted){
      const count=(pendingAuthorizations.get(subject)||1)-1;
      if(count)pendingAuthorizations.set(subject,count);else pendingAuthorizations.delete(subject);
      pendingAuthorizationCount--;
    }
    pendingConsentLeases.delete(lease);
  }
  function revokeAuthorizations(subject){
    for(const [id,authorization]of paidAuthorizations)if(authorization.subject===subject)paidAuthorizations.delete(id);
    for(const lease of pendingConsentLeases)if(lease.subject===subject)lease.revoked=true;
  }

  async function cloudFetch(path,token,options={}){
    const response=await fetchImpl(`${gateway}${path}`,{
      ...options,
      headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json',Accept:'application/json',...(options.headers||{})},
      redirect:'error',signal:AbortSignal.timeout(30000)
    });
    let raw;try{raw=await response.json();}catch{fail('CLOUDBASE_RESPONSE_INVALID',502);}
    if(!response.ok)fail(response.status===401?'AUTH_INVALID':'CLOUDBASE_REQUEST_FAILED',response.status===401?401:502);
    return unwrap(raw);
  }
  async function identity(token){
    if(authRequests>=maxConcurrentAuthRequests)fail('AUTH_CONCURRENCY_LIMIT',429);
    authRequests++;
    try{
      const value=await cloudFetch(`/auth/v1/token/introspect?client_id=${encodeURIComponent(envId)}`,token,{method:'GET',headers:{'Content-Type':'application/json'}});
      if(!value||value.token_type!=='Bearer'||value.client_id!==envId||typeof value.sub!=='string'||!value.sub)fail('AUTH_INVALID',401);
      return{sub:value.sub,scope:typeof value.scope==='string'?value.scope:''};
    }finally{authRequests--;}
  }
  async function invoke(token,payload){
    const value=await cloudFetch(`/v1/functions/${encodeURIComponent(functionName)}`,token,{method:'POST',body:JSON.stringify(payload)});
    if(!value||typeof value!=='object')fail('CLOUDBASE_RESPONSE_INVALID',502);
    if(value.ok===false)fail(/^[A-Z][A-Z0-9_]{1,80}$/u.test(value.error||'')?value.error:'CLOUDBASE_REQUEST_FAILED',statusForCloudError(value.error));
    return value;
  }
  async function handle(request){
    try{
      if(request.method!=='POST')fail('METHOD_NOT_ALLOWED',405);
      const path=new URL(request.url).pathname,isProvider=path==='/api/provider',action=isProvider?'provider':SAFE_ROUTES.get(path);
      if(!action)fail('ROUTE_NOT_FOUND',404);
      if(isProvider&&typeof providerExecute!=='function')fail('PROVIDER_CHANNEL_DISABLED',503);
      assertOrigin(request,publicOrigin);
      const temporaryKey=request.headers.get('x-dramago-provider-key');
      if(temporaryKey!==null&&(!byok||!isProvider))fail('CLIENT_SECRET_FORBIDDEN',400);
      const token=bearer(request),body=isProvider?await readProviderBody(request):action==='feedback'?await readFeedbackBody(request):await readBody(request),who=await identity(token);
      if(path!=='/api/session')csrf(request);
      if(action==='feedback'){
        if(typeof feedbackExecute!=='function')fail('FEEDBACK_UNAVAILABLE',503);
        return json(await feedbackExecute({body,identity:who,cloudInvoke:payload=>invoke(token,payload)}));
      }
      if(isProvider||action==='authorize')assertProviderMode(body);
      if(workbenchPaid&&action==='execute')fail('EXECUTION_MODE_CHANGED',409);
      if(isProvider){
        if(!body||typeof body!=='object'||Array.isArray(body))fail('REQUEST_INVALID',400);
        if(['endpoint','url','messages','headers','endpoint_hash'].some(key=>Object.hasOwn(body,key)))fail('CUSTOM_PROXY_FORBIDDEN',400);
        let customEndpoint=null;
        if(workbenchPaid){
          const authorization=paidAuthorizations.get(body.authorization_id);
          if(!authorization||authorization.subject!==who.sub||authorization.expiresAt<=Date.now())fail('WORKBENCH_AUTHORIZATION_REQUIRED',403);
          if(!availableProviders.has(body.provider))fail('WORKBENCH_PROVIDER_UNAVAILABLE',409);
          if(!authorization.targets.has(JSON.stringify([body.role,body.provider,body.model])))fail('WORKBENCH_AUTHORIZATION_REQUIRED',403);
          if(body.provider==='custom'){
            customEndpoint=authorization.customEndpoints.get(JSON.stringify([body.role,body.model]));
            if(!customEnabled||!customEndpoint)fail('WORKBENCH_AUTHORIZATION_REQUIRED',403);
          }
        }
        if(byok&&(typeof temporaryKey!=='string'||temporaryKey.length<8||temporaryKey.length>1000||!/^[\x21-\x7e]+$/u.test(temporaryKey)))fail('TEMPORARY_KEY_REQUIRED',400);
        const owned=activeProviders.get(who.sub)||0;
        if(owned>=MAX_ACCOUNT_PROVIDER_REQUESTS||providerRequests>=MAX_PROVIDER_REQUESTS)fail('PROVIDER_CONCURRENCY_LIMIT',429);
        activeProviders.set(who.sub,owned+1);providerRequests++;
        try{return json(await providerExecute({body,identity:who,temporaryKey:byok?temporaryKey:undefined,customEndpoint,cloudInvoke:payload=>invoke(token,payload)}));}
        finally{
          const remaining=(activeProviders.get(who.sub)||1)-1;
          if(remaining)activeProviders.set(who.sub,remaining);else activeProviders.delete(who.sub);
          providerRequests--;
          if(workbenchPaid&&body.role==='validator')paidAuthorizations.delete(body.authorization_id);
        }
      }
      const reserved=workbenchPaid&&action==='authorize';
      const prepared=reserved?preparePaidAuthorization(body,who.sub):null;
      // Revoke pending consent before awaiting the control plane. A response
      // already in flight must not recreate a grant after logout completes.
      if(path==='/api/logout')revokeAuthorizations(who.sub);
      let result;
      try{result=await invoke(token,actionPayload(action,prepared?.body||body));}
      finally{if(reserved)releaseAuthorization(who.sub,prepared.lease);}
      if(workbenchPaid&&action==='authorize'){
        if(prepared.lease.revoked)fail('WORKBENCH_AUTHORIZATION_REQUIRED',403);
        const now=Date.now();
        const expiresAt=Math.min(Number(result.expires_at),now+WORKBENCH_AUTHORIZATION_TTL_MS);
        if(!/^[A-Za-z0-9_-]{16,120}$/u.test(result.authorization_id||'')||!Number.isFinite(expiresAt)||expiresAt<=now)fail('CLOUDBASE_RESPONSE_INVALID',502);
        if(paidAuthorizations.size>=MAX_WORKBENCH_AUTHORIZATIONS&&!paidAuthorizations.has(result.authorization_id))fail('WORKBENCH_AUTHORIZATION_LIMIT',503);
        paidAuthorizations.set(result.authorization_id,{subject:who.sub,requestId:prepared.lease.requestId,expiresAt,targets:prepared.lease.targets,customEndpoints:prepared.lease.customEndpoints});
      }
      if(action==='fingerprint'){
        const expected=sha256(`dramago-gate-d:${who.sub}`);
        if(result.subject_hash!==expected)fail('IDENTITY_BINDING_MISMATCH',403);
      }
      if(path==='/api/session'){
        // Ordinary session reads must be idempotent across tabs. Rotate only
        // after an explicit sign-in boundary or when no valid session cookie exists.
        const current=csrfCookie(request),csrfToken=current&&body.rotate_csrf!==true?current:randomToken();
        const accessAllowed=result.access_allowed===true;
        const executionMode=accessAllowed&&providerExecutionMode!=='legacy_smoke'?providerExecutionMode:'disabled';
        return json({ok:true,authenticated:true,mode:'cloudbase_email',access_allowed:accessAllowed,
          subject_hash:result.subject_hash,
          real_ai_enabled:['paid_smoke','byok'].includes(executionMode),ai_execution_mode:executionMode,csrf_token:csrfToken,
          feedback_available:typeof feedbackExecute==='function',
          ...(['paid_smoke','byok'].includes(executionMode)?{available_providers:[...availableProviders]}:{})},200,{
          'Set-Cookie':csrfSetCookie(csrfToken)
        });
      }
      if(path==='/api/logout'){
        return json({ok:true,logged_out:true},200,{'Set-Cookie':csrfSetCookie('',0)});
      }
      return json(result);
    }catch(error){return safeError(error);}
  }
  return{handle};
}

export const bridgeInternals=Object.freeze({COOKIE_NAME,COOKIE_MAX_AGE,MAX_BODY_BYTES,MAX_PROVIDER_BODY_BYTES,sha256});
