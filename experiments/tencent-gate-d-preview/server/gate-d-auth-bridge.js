import {createGateDBridge} from './gate-d-auth-bridge-core.js';
import {createProviderChannel} from './gate-d-provider-channel-core.js';

const PROVIDER_MODE_ENV='DRAMAGO_PROVIDER_EXECUTION_MODE';
const PROVIDER_PAID_SMOKE_UNLOCK_ENV='DRAMAGO_PAID_SMOKE_UNLOCK';
const PROVIDER_SECRET_ENV=Object.freeze({
  deepseek:'DRAMAGO_TEST_DEEPSEEK_API_KEY',
  zhipu:'DRAMAGO_TEST_ZHIPU_API_KEY',
  qwen_bailian:'DRAMAGO_TEST_QWEN_API_KEY',
  siliconflow:'DRAMAGO_TEST_SILICONFLOW_API_KEY',
  openrouter:'DRAMAGO_TEST_OPENROUTER_API_KEY'
});

function providerMode(env){
  const configured=String(env?.[PROVIDER_MODE_ENV]||'preview_mock').trim();
  if(configured==='preview_mock')return'preview_mock';
  if(configured==='paid_smoke')return env?.[PROVIDER_PAID_SMOKE_UNLOCK_ENV]==='approved'?'paid':'preview_mock';
  throw Object.assign(new Error('PROVIDER_CHANNEL_DISABLED'),{code:'PROVIDER_CHANNEL_DISABLED',status:503});
}

function providerSecret(env,provider){
  const key=PROVIDER_SECRET_ENV[provider];
  return key?env?.[key]||'':'';
}

async function executeProvider({body,cloudInvoke},env){
  const channel=createProviderChannel({
    mode:providerMode(env),
    resolveSecret:provider=>providerSecret(env,provider),
    claim:value=>cloudInvoke({
      action:'provider_claim',authorization_id:value.authorization_id,request_id:value.request_id,
      role:value.role,provider:value.provider,model:value.model,target:value.target,
      owner_hash:value.owner_hash,request_hash:value.request_hash,prepared_at:value.prepared_at
    }),
    markSent:value=>cloudInvoke({
      action:'provider_mark_sent',request_id:value.request_id,owner_hash:value.owner_hash,sent_at:value.sent_at
    }),
    finish:value=>cloudInvoke({
      action:'provider_finish',request_id:value.request_id,owner_hash:value.owner_hash,status:value.status,
      error_code:value.error_code,diagnostics:value.diagnostics||null,finished_at:value.finished_at
    })
  });
  return channel.execute(body);
}

export function handleGateDRequest(request,env={}){
  const bridge=createGateDBridge({
    envId:'dramago-v14-preview-d5bhad4950a4',
    functionName:'gate-d-preview-control',
    publicOrigin:env.DRAMAGO_PUBLIC_ORIGIN??null,
    providerExecutionMode:providerMode(env)==='paid'?'legacy_smoke':'preview_mock',
    providerExecute:value=>executeProvider(value,env)
  });
  return bridge.handle(request);
}

export const providerRuntimeInternals=Object.freeze({
  PROVIDER_MODE_ENV,PROVIDER_PAID_SMOKE_UNLOCK_ENV,PROVIDER_SECRET_ENV,providerMode
});
