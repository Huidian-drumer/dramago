import {createGateDBridge} from '../tencent-gate-d-preview/server/gate-d-auth-bridge-core.js';
import {createProviderChannel} from '../tencent-gate-d-preview/server/gate-d-provider-channel-core.js';
import {providerRuntimeInternals} from '../tencent-gate-d-preview/server/gate-d-auth-bridge.js';
import {HOSTED_PROVIDER_IDS} from '../../worker/provider-registry.mjs';
import {createSafeCustomTransport,validateCustomEndpoint} from './safe-custom-transport.mjs';
import {createFeedbackMailer} from './feedback-mailer.mjs';
import {createFeedbackService} from './feedback-service.mjs';
import {createProductionRuntime} from './production-runtime.mjs';

export const WEB_PROVIDER_TIMEOUT_MS=180_000;
export const WEB_REQUEST_TIMEOUT_MS=330_000;

// Separate HTTP/Web Function runtime. It must be deployed behind a verified
// gateway with a sufficient timeout; the EdgeOne handler stays at 110 seconds.
// Public BYOK is opt-in for this runtime only. No credential is retained and
// no claim is made about the model provider's independent retention policy.
export function createWebFunctionHandler({env={},cloudFetch=fetch,providerFetch=fetch,providerTimeoutMs=WEB_PROVIDER_TIMEOUT_MS,customFetch=null,feedbackMailer=null}={}){
  const byok=env.DRAMAGO_PROVIDER_EXECUTION_MODE==='byok';
  if(byok&&env.DRAMAGO_BYOK_ENABLED!=='approved')throw new Error('BYOK_DISABLED');
  if(byok&&!env.DRAMAGO_PUBLIC_ORIGIN)throw new Error('PUBLIC_ORIGIN_REQUIRED');
  const mode=byok?'paid':providerRuntimeInternals.providerMode(env);
  const workbenchPaid=mode==='paid'&&env.DRAMAGO_PAID_WORKBENCH_ENABLED==='approved';
  const customEnabled=byok&&env.DRAMAGO_CUSTOM_PROVIDER_ENABLED==='approved';
  if(customEnabled&&customFetch!==null&&typeof customFetch!=='function')throw new Error('CUSTOM_PROVIDER_DISABLED');
  const safeCustomFetch=customEnabled?(customFetch||createSafeCustomTransport()):null;
  const feedback=createFeedbackService({mailer:feedbackMailer??createFeedbackMailer({env})});
  const paidProviders=workbenchPaid?Object.entries(providerRuntimeInternals.PROVIDER_SECRET_ENV)
    .filter(([,name])=>{
      const key=typeof env[name]==='string'?env[name].trim():'';
      return key.length>0&&key.length<=1000&&!/[\r\n]/u.test(key);
    }).map(([provider])=>provider):[];
  const bridge=createGateDBridge({
    envId:'dramago-v14-preview-d5bhad4950a4',functionName:'gate-d-preview-control',
    publicOrigin:env.DRAMAGO_PUBLIC_ORIGIN??null,fetchImpl:cloudFetch,
    providerExecutionMode:byok?'byok':workbenchPaid?'paid_smoke':mode==='paid'?'legacy_smoke':'preview_mock',paidProviders:byok?[...HOSTED_PROVIDER_IDS,...(customEnabled?['custom']:[])]:paidProviders,
    validateCustomEndpoint:customEnabled?validateCustomEndpoint:null,
    feedbackExecute:feedback.available?feedback.execute:null,
    providerExecute:async({body,cloudInvoke,temporaryKey,customEndpoint=null})=>{
      const channel=createProviderChannel({
        mode,runtimeProfile:'web_function',timeoutMs:providerTimeoutMs,fetchImpl:providerFetch,
        customEndpoint:body.provider==='custom'?customEndpoint:null,
        customFetch:body.provider==='custom'?safeCustomFetch:null,
        resolveSecret:async provider=>{
          if(byok)return temporaryKey;
          const name=providerRuntimeInternals.PROVIDER_SECRET_ENV[provider];return name?env[name]||'':'';
        },
        claim:value=>cloudInvoke({action:'provider_claim',authorization_id:value.authorization_id,request_id:value.request_id,
          ...(byok?{execution_mode:'byok'}:{}),
          role:value.role,provider:value.provider,model:value.model,target:value.target,
          ...(value.provider==='custom'?{endpoint_hash:value.endpoint_hash}:{}),
          owner_hash:value.owner_hash,request_hash:value.request_hash,prepared_at:value.prepared_at}),
        markSent:value=>cloudInvoke({action:'provider_mark_sent',request_id:value.request_id,owner_hash:value.owner_hash,sent_at:value.sent_at}),
        finish:value=>cloudInvoke({action:'provider_finish',request_id:value.request_id,owner_hash:value.owner_hash,status:value.status,
          error_code:value.error_code,diagnostics:value.diagnostics||null,finished_at:value.finished_at})
      });
      return channel.execute(body);
    }
  });
  const production=createProductionRuntime({env,authenticate:async request=>{
    // The existing fingerprint route verifies Origin, CSRF, CloudBase bearer identity and access.
    // Forward no script text or provider credentials to the identity service.
    const headers=new Headers(request.headers); headers.delete('content-length');
    const response=await bridge.handle(new Request(new URL('/api/fingerprint',request.url),{method:'POST',headers,body:'{}'}));
    if(!response.ok)return response;
    const verified=await response.json();
    if(verified.access_allowed!==true||!/^[a-f0-9]{64}$/.test(verified.subject_hash||'')){
      return Response.json({ok:false,error:'ACCESS_DENIED'},{status:403,headers:{'cache-control':'no-store'}});
    }
    return verified.subject_hash;
  }});
  return{handle:request=>new URL(request.url).pathname.startsWith('/api/production/')?production.handle(request):bridge.handle(request),
    start:production.start,stop:production.stop,executionMode:byok?'byok':mode,feedbackAvailable:feedback.available};
}
