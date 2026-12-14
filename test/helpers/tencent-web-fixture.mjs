import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createWebFunctionHandler} from '../../experiments/tencent-web-function/handler.mjs';
import {createWebFunctionServer} from '../../experiments/tencent-web-function/server.mjs';

export const publicOrigin='https://dramago.cc';
export const token='synthetic_access_token_for_local_web_runtime';
export const writerContent=JSON.stringify({title:'本地合成验证',output_kind:'full',content:'你收好信件，决定明天再与朋友商议。'});
export const providerInput=(extra={})=>({authorization_id:'authorization_synthetic_123456',request_id:'request_web_synthetic_123',
  role:'writer',provider:'deepseek',model:'deepseek-v4-pro',confirm_cost:true,confirm_disclosure:true,
  brief:{operation:'CREATE',target_scope:{type:'full'},user_instruction:'本地合成验证，不是真实作品。',output_preferences:{target_length:100}},...extra});

export function fixture({mode='preview_mock',workbenchPaid=false,providerFetch=async()=>{throw new Error('UNEXPECTED_PROVIDER_FETCH');},providerTimeoutMs,freshGrants=false}={}){
  const audit=[],attempts=new Map();let providerCalls=0,cloudCalls=0;
  const env={DRAMAGO_PUBLIC_ORIGIN:publicOrigin,DRAMAGO_PROVIDER_EXECUTION_MODE:mode,
    ...(mode==='byok'?{DRAMAGO_BYOK_ENABLED:'approved'}:{}),
    ...(workbenchPaid?{DRAMAGO_PAID_WORKBENCH_ENABLED:'approved'}:{}),
    ...(mode==='paid_smoke'?{DRAMAGO_PAID_SMOKE_UNLOCK:'approved',DRAMAGO_TEST_DEEPSEEK_API_KEY:'synthetic-key-not-a-real-provider-key'}:{})};
  const handler=createWebFunctionHandler({env,providerTimeoutMs,
    cloudFetch:async(url,options)=>{
      cloudCalls++;
      assert.equal(new URL(url).host,'dramago-v14-preview-d5bhad4950a4.api.tcloudbasegateway.com');
      const subject=new Headers(options.headers).get('authorization')===`Bearer ${token}`?'synthetic-web-user':'another-synthetic-web-user';
      if(url.includes('/token/introspect'))return Response.json({token_type:'Bearer',client_id:'dramago-v14-preview-d5bhad4950a4',sub:subject});
      const body=JSON.parse(options.body);audit.push(body);
      if(body.action==='fingerprint')return Response.json({ok:true,subject_hash:createHash('sha256').update(`dramago-gate-d:${subject}`).digest('hex'),access_allowed:true});
      if(body.action==='authorize')return Response.json({ok:true,authorization_id:freshGrants?'authorization_synthetic_'+audit.length:providerInput().authorization_id,expires_at:Date.now()+60000});
      if(body.action==='provider_claim'){
        if(attempts.has(body.request_id))return Response.json({ok:true,claimed:false});
        attempts.set(body.request_id,{...body,status:'prepared'});return Response.json({ok:true,claimed:true});
      }
      if(body.action==='provider_mark_sent')attempts.get(body.request_id).status='sent';
      if(body.action==='provider_finish')Object.assign(attempts.get(body.request_id),body);
      return Response.json({ok:true});
    },providerFetch:async(...args)=>{providerCalls++;return providerFetch(...args);}
  });
  const call=(path,{body={},csrf,origin=publicOrigin,authenticated=true,accessToken=token,temporaryKey}={})=>handler.handle(new Request(publicOrigin+path,{
    method:'POST',headers:{'content-type':'application/json',origin,'sec-fetch-site':'same-origin',
      ...(authenticated?{authorization:`Bearer ${accessToken}`} :{}),
      ...(temporaryKey!==undefined?{'x-dramago-provider-key':temporaryKey}:{}),
      ...(csrf?{cookie:`__Host-dramago_gate_d_csrf=${csrf}`,'x-dramago-csrf':csrf}:{})},body:JSON.stringify(body)}));
  return{env,handler,call,audit,attempts,get providerCalls(){return providerCalls;},get cloudCalls(){return cloudCalls;}};
}

export async function localServer(value,publicDirectory){
  const server=createWebFunctionServer({env:value.env,handler:value.handler,publicDirectory});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  return{server,origin,close:async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
