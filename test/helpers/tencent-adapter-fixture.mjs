import {readFile} from 'node:fs/promises';
import {runInNewContext} from 'node:vm';

// Executes the shipped adapter with a controlled CloudBase SDK substitute.
// This is adapter-level validation, not a real browser or real identity test.
export async function adapterFixture({profile,fetchImpl,abortSignal=AbortSignal}={}){
  const auth={getAccessToken:async()=>({accessToken:'synthetic-adapter-identity-token'}),
    getLoginState:async()=>({user:{uid:'synthetic-user'}}),signOut:async()=>{}};
  const window={__DRAMAGO_TENCENT_CONFIG__:{envId:'synthetic-env',functionName:'synthetic-function',providerPreview:true,
    ...(profile?{transportProfile:profile}:{})},cloudbase:{init:()=>({auth:()=>auth})}};
  runInNewContext(await readFile(new URL('../../browser-local/tencent-cloudbase-adapter.js',import.meta.url),'utf8'),
    {window,navigator:{},fetch:fetchImpl,AbortSignal:abortSignal,sessionStorage:{getItem:()=>null}});
  return window.DramaGoCloudAdapter;
}
