import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalJWKSet,exportJWK,generateKeyPair,SignJWT} from 'jose';
import {createAuthService,verifyKindeTokens} from '../browser-local/edge-auth.mjs';
import {decryptJson,encryptJson,sha256Hex} from '../browser-local/edge-crypto.mjs';

class AuthStore{
  constructor(){this.flows=new Map();this.sessions=new Map();}
  async createFlow(row){this.flows.set(row.state_hash,{...row,status:'pending'});}
  async consumeFlow(hash,now){const row=this.flows.get(hash);if(!row||row.status!=='pending'||row.expires_at<=now)return null;row.status='consumed';return row;}
  async createSession(row){this.sessions.set(row.session_hash,{...row,last_seen_at:row.created_at,revoked_at:null,token_version:0,refresh_state:'idle',refresh_owner:null,refresh_started_at:null,refresh_finished_at:null,refresh_error_code:null});}
  async getSession(hash){return this.sessions.get(hash)||null;}
  async updateSession(row){const current=this.sessions.get(row.session_hash);Object.assign(current,{csrf_hash:row.csrf_hash||current.csrf_hash,last_seen_at:row.last_seen_at,expires_at:row.expires_at});}
  async cacheSessionVerification(hash,version,currentCipher,verifiedCipher,now){const row=this.sessions.get(hash);if(!row||row.revoked_at||row.expires_at<=now||row.token_version!==version||row.token_cipher!==currentCipher||row.refresh_state!=='idle')return false;Object.assign(row,{token_cipher:verifiedCipher,last_seen_at:now});return true;}
  async claimSessionRefresh(hash,version,owner,now){const row=this.sessions.get(hash);if(!row||row.revoked_at||row.expires_at<=now||row.token_version!==version||row.refresh_state!=='idle')return false;Object.assign(row,{refresh_state:'refreshing',refresh_owner:owner,refresh_started_at:now,refresh_finished_at:null,refresh_error_code:null});return true;}
  async completeSessionRefresh(hash,version,owner,cipher,now){const row=this.sessions.get(hash);if(!row||row.revoked_at||row.token_version!==version||row.refresh_owner!==owner||row.refresh_state!=='refreshing')return false;Object.assign(row,{token_cipher:cipher,token_version:version+1,refresh_state:'idle',refresh_owner:null,refresh_finished_at:now,refresh_error_code:null,last_seen_at:now});return true;}
  async failSessionRefresh(hash,version,owner,state,error,now){const row=this.sessions.get(hash);if(!row||row.token_version!==version||row.refresh_owner!==owner||row.refresh_state!=='refreshing')return false;Object.assign(row,{refresh_state:state,refresh_owner:null,refresh_finished_at:now,refresh_error_code:error,last_seen_at:now});return true;}
  async revokeSession(hash,at){this.sessions.get(hash).revoked_at=at;}
}

const origin='http://127.0.0.1:8791';
const sessionKey=Buffer.alloc(32,7).toString('base64url');
const env={AUTH_MODE:'kinde',APP_ORIGIN:origin,KINDE_ISSUER:'https://dramago-test.kinde.com',KINDE_CLIENT_ID:'client-id',KINDE_CLIENT_SECRET:'client-secret',KINDE_AUDIENCE:'https://dramago.example/api',SESSION_ENCRYPTION_KEY:sessionKey};

test('OAuth BFF start and callback enforce state, PKCE, nonce and one-time flow consumption',async()=>{
  const store=new AuthStore(),requests=[];
  const fetcher=async(url,options)=>{requests.push({url,body:String(options.body)});return new Response(JSON.stringify({access_token:'access',id_token:'identity',refresh_token:'refresh',expires_in:3600}),{headers:{'content-type':'application/json'}});};
  const auth=createAuthService({fetcher,verifyTokens:async({tokens,nonce,requireId})=>{assert.equal(tokens.refresh_token,'refresh');assert.ok(nonce);assert.equal(requireId,true);return{sub:'user-1'};}});
  const started=await auth.start(new Request(origin+'/auth/login?return_to=%2F%3Fwork_id%3Dw1'),env,store);assert.equal(started.status,302);
  const location=new URL(started.headers.get('location')),state=location.searchParams.get('state'),flowCookie=started.headers.get('set-cookie').split(';')[0];
  assert.equal(location.origin,env.KINDE_ISSUER);assert.equal(location.searchParams.get('code_challenge_method'),'S256');assert.ok(location.searchParams.get('code_challenge'));assert.equal(location.searchParams.get('scope'),'openid profile email offline');assert.equal(location.searchParams.get('audience'),env.KINDE_AUDIENCE);
  const callback=new Request(`${origin}/auth/callback?state=${encodeURIComponent(state)}&code=code-1`,{headers:{cookie:flowCookie}}),done=await auth.callback(callback,env,store);assert.equal(done.status,302);assert.equal(done.headers.get('location'),`${origin}/?work_id=w1`);assert.match(requests[0].body,/code_verifier=/u);assert.doesNotMatch(requests[0].body,/state=/u);
  await assert.rejects(()=>auth.callback(callback,env,store),e=>e.code==='OAUTH_STATE_INVALID');
});

test('OAuth callback rejects missing/mismatched state and an explicit provider cancellation',async()=>{
  const auth=createAuthService({fetcher:async()=>{throw new Error('must not call');},verifyTokens:async()=>({sub:'none'})}),store=new AuthStore();
  let r=await auth.start(new Request(origin+'/auth/login'),env,store),location=new URL(r.headers.get('location')),cookie=r.headers.get('set-cookie').split(';')[0];
  await assert.rejects(()=>auth.callback(new Request(`${origin}/auth/callback?state=wrong&code=x`,{headers:{cookie}}),env,store),e=>e.code==='OAUTH_STATE_INVALID');
  r=await auth.start(new Request(origin+'/auth/login'),env,store);location=new URL(r.headers.get('location'));cookie=r.headers.get('set-cookie').split(';')[0];
  await assert.rejects(()=>auth.callback(new Request(`${origin}/auth/callback?state=${location.searchParams.get('state')}&error=access_denied`,{headers:{cookie}}),env,store),e=>e.code==='KINDE_AUTH_CANCELLED');
});

test('registration route uses the documented Kinde prompt=create without changing the OAuth safety fields',async()=>{
  const auth=createAuthService(),store=new AuthStore(),started=await auth.start(new Request(origin+'/auth/register'),env,store,{registration:true}),location=new URL(started.headers.get('location'));
  assert.equal(location.searchParams.get('prompt'),'create');assert.equal(location.searchParams.get('code_challenge_method'),'S256');assert.ok(location.searchParams.get('state'));assert.ok(location.searchParams.get('nonce'));
});

test('OAuth callback refuses a session that cannot support the promised seven-day refresh window',async()=>{
  const store=new AuthStore();
  const auth=createAuthService({fetcher:async()=>new Response(JSON.stringify({access_token:'access',id_token:'identity',expires_in:3600}),{headers:{'content-type':'application/json'}}),verifyTokens:async()=>({sub:'user-1'})});
  const started=await auth.start(new Request(origin+'/auth/login'),env,store),location=new URL(started.headers.get('location')),cookie=started.headers.get('set-cookie').split(';')[0];
  await assert.rejects(()=>auth.callback(new Request(`${origin}/auth/callback?state=${location.searchParams.get('state')}&code=code-1`,{headers:{cookie}}),env,store),e=>e.code==='KINDE_REFRESH_TOKEN_REQUIRED');
  assert.equal(store.sessions.size,0);
});

test('JWT verification accepts only trusted RS256 issuer/audience/expiry and matching verified identity',async()=>{
  const {publicKey,privateKey}=await generateKeyPair('RS256'),jwk=await exportJWK(publicKey);jwk.kid='kid-1';jwk.alg='RS256';jwk.use='sig';const jwks=createLocalJWKSet({keys:[jwk]});
  const now=Math.floor(Date.now()/1000),config={issuer:env.KINDE_ISSUER,audience:env.KINDE_AUDIENCE,clientId:env.KINDE_CLIENT_ID};
  const sign=(claims,aud,exp=now+300,iss=config.issuer)=>new SignJWT(claims).setProtectedHeader({alg:'RS256',kid:'kid-1'}).setIssuer(iss).setAudience(aud).setIssuedAt(now).setExpirationTime(exp).sign(privateKey);
  const access=await sign({sub:'user-1'},config.audience),identity=await sign({sub:'user-1',email_verified:true,nonce:'nonce-1'},config.clientId);
  assert.equal((await verifyKindeTokens({tokens:{access_token:access,id_token:identity},config,nonce:'nonce-1',requireId:true,jwks})).sub,'user-1');
  const expiredIdentity=await sign({sub:'user-1',email_verified:true,nonce:'nonce-1'},config.clientId,now-20);
  assert.equal((await verifyKindeTokens({tokens:{access_token:access,id_token:expiredIdentity},config,jwks})).sub,'user-1');
  await assert.rejects(()=>verifyKindeTokens({tokens:{access_token:access,id_token:identity},config:{...config,audience:'wrong'},nonce:'nonce-1',requireId:true,jwks}));
  await assert.rejects(()=>verifyKindeTokens({tokens:{access_token:access,id_token:identity},config:{...config,issuer:'https://wrong.kinde.com'},nonce:'nonce-1',requireId:true,jwks}));
  await assert.rejects(async()=>verifyKindeTokens({tokens:{access_token:await sign({sub:'user-1'},config.audience,now-20),id_token:identity},config,nonce:'nonce-1',requireId:true,jwks}));
  const futureIat=new SignJWT({sub:'user-1'}).setProtectedHeader({alg:'RS256',kid:'kid-1'}).setIssuer(config.issuer).setAudience(config.audience).setIssuedAt(now+120).setExpirationTime(now+300).sign(privateKey);
  await assert.rejects(async()=>verifyKindeTokens({tokens:{access_token:await futureIat},config,jwks}),e=>e.code==='TOKEN_TIME_INVALID');
  await assert.rejects(()=>verifyKindeTokens({tokens:{access_token:access,id_token:identity},config,nonce:'different',requireId:true,jwks}),e=>e.code==='OIDC_NONCE_INVALID');
});

test('a verified stored access token is cached without bypassing D1 revocation or configuration binding',async()=>{
  const store=new AuthStore(),raw='session-cached-verification',hash=await sha256Hex(raw),now=Date.now(),tokens={access_token:'signed-access-token',refresh_token:'refresh-1'};
  await store.createSession({session_hash:hash,user_sub:'user-1',auth_mode:'kinde',csrf_hash:await sha256Hex('csrf'),token_cipher:await encryptJson(tokens,sessionKey),created_at:now-1000,expires_at:now+3600000});
  let verificationCalls=0;
  const auth=createAuthService({verifyTokens:async()=>{verificationCalls++;return{sub:'user-1',access:{exp:Math.floor(Date.now()/1000)+3600}};}}),request=()=>new Request(origin+'/auth/session',{headers:{cookie:`dramago_session=${raw}`}});
  await auth.session(request(),env,store);await auth.session(request(),env,store);assert.equal(verificationCalls,1);
  const newIsolateAuth=createAuthService({verifyTokens:async()=>{throw new Error('persisted verification metadata should be reusable across isolates');}});
  await newIsolateAuth.session(request(),env,store);
  await auth.session(request(),{...env,KINDE_AUDIENCE:'https://dramago.example/other-api'},store);assert.equal(verificationCalls,2);
  store.sessions.get(hash).revoked_at=Date.now();
  await assert.rejects(()=>auth.session(request(),env,store),e=>e.code==='AUTH_REQUIRED');assert.equal(verificationCalls,2);
});

test('expired access token refresh persists the new encrypted tokens without being rolled back by session description',async()=>{
  const store=new AuthStore(),raw='session-refresh-token',hash=await sha256Hex(raw),now=Date.now();
  const oldTokens={access_token:'expired-access',id_token:'expired-identity',refresh_token:'refresh-1'};
  const oldCipher=await encryptJson(oldTokens,sessionKey);
  await store.createSession({session_hash:hash,user_sub:'user-1',auth_mode:'kinde',csrf_hash:await sha256Hex('old-csrf'),token_cipher:oldCipher,created_at:now-1000,expires_at:now+3600000});
  let verificationCalls=0,refreshCalls=0;
  const auth=createAuthService({
    fetcher:async(url,options)=>{refreshCalls++;assert.equal(url,`${env.KINDE_ISSUER}/oauth2/token`);assert.match(String(options.body),/grant_type=refresh_token/u);return new Response(JSON.stringify({access_token:'fresh-access',refresh_token:'refresh-2',expires_in:3600}),{headers:{'content-type':'application/json'}});},
    verifyTokens:async({tokens})=>{verificationCalls++;if(tokens.access_token==='expired-access')throw Object.assign(new Error('expired'),{code:'ERR_JWT_EXPIRED'});assert.equal(tokens.access_token,'fresh-access');return{sub:'user-1'};}
  });
  const described=await auth.describe(new Request(origin+'/auth/session',{headers:{cookie:`dramago_session=${raw}`}}),env,store);
  assert.equal(described.authenticated,true);assert.equal(refreshCalls,1);assert.equal(verificationCalls,2);
  const persisted=store.sessions.get(hash);assert.notEqual(persisted.token_cipher,oldCipher);
  assert.deepEqual(await decryptJson(persisted.token_cipher,sessionKey),{access_token:'fresh-access',id_token:'expired-identity',refresh_token:'refresh-2',expires_in:3600});
});

test('concurrent refresh obtains one lease and never sends the rotating refresh token twice',async()=>{
  const store=new AuthStore(),raw='session-concurrent-refresh',hash=await sha256Hex(raw),now=Date.now(),oldCipher=await encryptJson({access_token:'expired',id_token:'identity',refresh_token:'refresh-1'},sessionKey);
  await store.createSession({session_hash:hash,user_sub:'user-1',auth_mode:'kinde',csrf_hash:await sha256Hex('csrf'),token_cipher:oldCipher,created_at:now-1000,expires_at:now+3600000});
  let release,started,refreshCalls=0;const startedPromise=new Promise(resolve=>{started=resolve;}),releasePromise=new Promise(resolve=>{release=resolve;});
  const auth=createAuthService({fetcher:async()=>{refreshCalls++;started();await releasePromise;return new Response(JSON.stringify({access_token:'fresh',refresh_token:'refresh-2'}),{headers:{'content-type':'application/json'}});},verifyTokens:async({tokens})=>{if(tokens.access_token==='expired')throw Object.assign(new Error('expired'),{code:'ERR_JWT_EXPIRED'});return{sub:'user-1'};}});
  const request=()=>new Request(origin+'/auth/session',{headers:{cookie:`dramago_session=${raw}`}}),first=auth.session(request(),env,store);await startedPromise;
  await assert.rejects(()=>auth.session(request(),env,store),e=>e.code==='SESSION_REFRESH_IN_PROGRESS');assert.equal(refreshCalls,1);
  release();await first;assert.equal(refreshCalls,1);assert.equal(store.sessions.get(hash).token_version,1);assert.equal(store.sessions.get(hash).refresh_state,'idle');
});

test('an uncertain refresh outcome is persisted and never retried automatically',async()=>{
  const store=new AuthStore(),raw='session-unknown-refresh',hash=await sha256Hex(raw),now=Date.now(),oldCipher=await encryptJson({access_token:'expired',id_token:'identity',refresh_token:'refresh-1'},sessionKey);
  await store.createSession({session_hash:hash,user_sub:'user-1',auth_mode:'kinde',csrf_hash:await sha256Hex('csrf'),token_cipher:oldCipher,created_at:now-1000,expires_at:now+3600000});
  let refreshCalls=0;const auth=createAuthService({fetcher:async()=>{refreshCalls++;throw new TypeError('network uncertain');},verifyTokens:async()=>{throw Object.assign(new Error('expired'),{code:'ERR_JWT_EXPIRED'});}}),request=()=>new Request(origin+'/auth/session',{headers:{cookie:`dramago_session=${raw}`}});
  await assert.rejects(()=>auth.session(request(),env,store),e=>e.code==='SESSION_REFRESH_OUTCOME_UNKNOWN');assert.equal(store.sessions.get(hash).refresh_state,'outcome_unknown');
  await assert.rejects(()=>auth.session(request(),env,store),e=>e.code==='SESSION_REFRESH_OUTCOME_UNKNOWN');assert.equal(refreshCalls,1);
});

test('session description rotates CSRF, expiry blocks use, and logout revokes locally',async()=>{
  const store=new AuthStore(),auth=createAuthService(),controlledEnv={AUTH_MODE:'controlled',APP_ORIGIN:origin};
  const login=await auth.controlledLogin(new Request(origin+'/auth/test-login',{method:'POST',headers:{origin}}),controlledEnv,store),cookie=login.response.headers.get('set-cookie').split(';')[0],initial=await login.response.json();
  const described=await auth.describe(new Request(origin+'/auth/session',{headers:{cookie}}),controlledEnv,store);assert.equal(described.authenticated,true);assert.notEqual(described.csrf_token,initial.csrf_token);
  await assert.rejects(()=>auth.logout(new Request(origin+'/auth/logout',{method:'POST',headers:{cookie,origin,'x-csrf-token':initial.csrf_token}}),controlledEnv,store),e=>e.code==='CSRF_REJECTED');
  await auth.logout(new Request(origin+'/auth/logout',{method:'POST',headers:{cookie,origin,'x-csrf-token':described.csrf_token}}),controlledEnv,store);
  assert.equal((await auth.describe(new Request(origin+'/auth/session',{headers:{cookie}}),controlledEnv,store)).authenticated,false);
  const second=await auth.controlledLogin(new Request(origin+'/auth/test-login',{method:'POST',headers:{origin}}),controlledEnv,store),secondCookie=second.response.headers.get('set-cookie').split(';')[0];for(const row of store.sessions.values())if(!row.revoked_at)row.expires_at=Date.now()-1;
  assert.equal((await auth.describe(new Request(origin+'/auth/session',{headers:{cookie:secondCookie}}),controlledEnv,store)).authenticated,false);
});
