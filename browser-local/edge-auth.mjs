import {createRemoteJWKSet,jwtVerify} from 'jose';
import {cookie,decryptJson,encryptJson,isLoopback,parseCookies,pkceChallenge,randomToken,sha256Hex} from './edge-crypto.mjs';
const DAY=86400000,SESSION_SECONDS=7*86400,FLOW_SECONDS=600;
const VERIFIED_ACCESS_META='__dramago_verified_access_v1';
const fail=(code,status=400)=>{throw Object.assign(new Error(code),{code,status});};
const jwksCache=new Map();
function issuerUrl(value){let url;try{url=new URL(String(value||''));}catch{fail('KINDE_CONFIG_INVALID',503);}if(url.protocol!=='https:'||!url.hostname.endsWith('.kinde.com')||url.username||url.password||!['','/'].includes(url.pathname)||url.search||url.hash)fail('KINDE_CONFIG_INVALID',503);return url.origin;}
export function authConfig(env,requestUrl){const requestOrigin=new URL(requestUrl).origin,appOrigin=String(env.APP_ORIGIN||requestOrigin).replace(/\/$/u,'');let parsed;try{parsed=new URL(appOrigin);}catch{fail('APP_ORIGIN_INVALID',503);}if(parsed.origin!==appOrigin||(!isLoopback(appOrigin)&&parsed.protocol!=='https:'))fail('APP_ORIGIN_INVALID',503);return{mode:env.AUTH_MODE||'disabled',issuer:env.KINDE_ISSUER?issuerUrl(env.KINDE_ISSUER):null,clientId:String(env.KINDE_CLIENT_ID||''),clientSecret:String(env.KINDE_CLIENT_SECRET||''),audience:String(env.KINDE_AUDIENCE||''),appOrigin,redirectUri:`${appOrigin}/auth/callback`,sessionKey:String(env.SESSION_ENCRYPTION_KEY||'')};}
function cookieNames(origin){const secure=!isLoopback(origin);return{secure,session:secure?'__Host-dramago_session':'dramago_session',flow:secure?'__Host-dramago_oauth':'dramago_oauth'};}
function safeReturnTo(value){const path=String(value||'/');return path.startsWith('/')&&!path.startsWith('//')&&!path.includes('\\')?path:'/';}
function originGuard(request,config){const origin=request.headers.get('origin');if(origin!==config.appOrigin)fail('ORIGIN_REJECTED',403);}
function assertTokenTime(payload){const now=Math.floor(Date.now()/1000);if(!Number.isInteger(payload.iat)||payload.iat>now+60||!Number.isInteger(payload.exp)||payload.exp<=payload.iat)fail('TOKEN_TIME_INVALID',401);}
export async function verifyKindeTokens({tokens,config,nonce=null,requireId=false,jwks=null}){if(!jwks){jwks=jwksCache.get(config.issuer);if(!jwks){jwks=createRemoteJWKSet(new URL(`${config.issuer}/.well-known/jwks`));jwksCache.set(config.issuer,jwks);}}const needsIdentity=Boolean(tokens.id_token&&(requireId||nonce));if(requireId&&!tokens.id_token)fail('ID_TOKEN_REQUIRED',401);const [access,identity]=await Promise.all([jwtVerify(tokens.access_token,jwks,{issuer:config.issuer,audience:config.audience,algorithms:['RS256'],clockTolerance:5}),needsIdentity?jwtVerify(tokens.id_token,jwks,{issuer:config.issuer,audience:config.clientId,algorithms:['RS256'],clockTolerance:5}):null]);assertTokenTime(access.payload);if(!access.payload.sub)fail('TOKEN_PURPOSE_INVALID',401);if(identity){assertTokenTime(identity.payload);if(nonce&&identity.payload.nonce!==nonce)fail('OIDC_NONCE_INVALID',401);if(identity.payload.sub!==access.payload.sub||identity.payload.email_verified!==true)fail('EMAIL_NOT_VERIFIED',401);}return{sub:access.payload.sub,access:access.payload,identity:identity?.payload||null};}
function bearerForm(body){return new URLSearchParams(body).toString();}
async function fetchWithTimeout(fetcher,url,options,timeoutMs){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);try{return await fetcher(url,{...options,signal:controller.signal});}finally{clearTimeout(timer);}}
async function tokenRequest(fetcher,config,body){let r;try{r=await fetchWithTimeout(fetcher,`${config.issuer}/oauth2/token`,{method:'POST',redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded'},body:bearerForm(body)},15000);}catch{const error=Object.assign(new TypeError('KINDE_TOKEN_NETWORK_FAILED'),{code:'KINDE_TOKEN_NETWORK_FAILED',status:502});throw error;}if(!r.ok){try{await r.body?.cancel();}catch{/* Response contents are intentionally discarded. */}fail(`KINDE_TOKEN_HTTP_${r.status}`,502);}let data;try{data=await r.json();}catch{fail('KINDE_TOKEN_RESPONSE_INVALID',502);}if(typeof data.access_token!=='string'||(body.grant_type==='authorization_code'&&typeof data.id_token!=='string'))fail('KINDE_TOKEN_INVALID',502);return data;}
async function authStage(code,run){try{return await run();}catch(error){if(typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{1,80}$/u.test(error.code))throw error;fail(code,502);}}
export function createAuthService({fetcher=fetch,verifyTokens=verifyKindeTokens}={}){
  const accessVerificationCache=new Map(),MAX_VERIFIED_ACCESS_TOKENS=64;
  function rememberVerifiedAccess(tokens,config,verified){
    const exp=Number(verified?.access?.exp);if(!Number.isFinite(exp)||exp<=Math.floor(Date.now()/1000))return verified;
    const key=`${config.issuer}\n${config.audience}\n${tokens.access_token}`;
    if(accessVerificationCache.size>=MAX_VERIFIED_ACCESS_TOKENS)accessVerificationCache.delete(accessVerificationCache.keys().next().value);
    accessVerificationCache.set(key,{verified,exp});return verified;
  }
  async function verifyStoredAccess(tokens,config){
    const key=`${config.issuer}\n${config.audience}\n${tokens.access_token}`,now=Math.floor(Date.now()/1000),cached=accessVerificationCache.get(key);
    if(cached?.exp>now)return cached.verified;
    if(cached)accessVerificationCache.delete(key);
    return rememberVerifiedAccess(tokens,config,await verifyTokens({tokens,config}));
  }
  function attachVerifiedAccess(tokens,config,verified){
    const exp=Number(verified?.access?.exp),sub=String(verified?.sub||'');
    if(!Number.isInteger(exp)||!sub)return tokens;
    return{...tokens,[VERIFIED_ACCESS_META]:{issuer:config.issuer,audience:config.audience,sub,exp}};
  }
  function readVerifiedAccess(tokens,config,row){
    const meta=tokens?.[VERIFIED_ACCESS_META];
    if(!meta||meta.issuer!==config.issuer||meta.audience!==config.audience||!Number.isInteger(meta.exp)||typeof meta.sub!=='string')return null;
    if(meta.sub!==row.user_sub)fail('SESSION_SUBJECT_MISMATCH',401);
    if(meta.exp<=Math.floor(Date.now()/1000))throw Object.assign(new Error('expired'),{code:'ERR_JWT_EXPIRED'});
    return{sub:meta.sub,access:{exp:meta.exp}};
  }
  async function persistVerifiedAccess(store,row,sessionHash,tokens,config,verified){
    const enriched=attachVerifiedAccess(tokens,config,verified);if(enriched===tokens||typeof store.cacheSessionVerification!=='function')return tokens;
    const cipher=await encryptJson(enriched,config.sessionKey),updated=await store.cacheSessionVerification(sessionHash,Number(row.token_version||0),row.token_cipher,cipher,Date.now());
    if(updated){row.token_cipher=cipher;return enriched;}return tokens;
  }
  async function start(request,env,store,{registration=false}={}){const config=authConfig(env,request.url);if(config.mode!=='kinde'||!config.issuer||!config.clientId||!config.clientSecret||!config.audience||!config.sessionKey)fail('KINDE_NOT_CONFIGURED',503);const state=randomToken(),verifier=randomToken(48),nonce=randomToken(),now=Date.now(),flow={verifier,nonce,return_to:safeReturnTo(new URL(request.url).searchParams.get('return_to')),registration};const[stateHash,flowCipher,challenge]=await Promise.all([sha256Hex(state),encryptJson(flow,config.sessionKey),pkceChallenge(verifier)]);await store.createFlow({state_hash:stateHash,flow_cipher:flowCipher,created_at:now,expires_at:now+FLOW_SECONDS*1000});const auth=new URL(`${config.issuer}/oauth2/auth`);for(const[k,v]of Object.entries({response_type:'code',client_id:config.clientId,redirect_uri:config.redirectUri,scope:'openid profile email offline',audience:config.audience,state,nonce,code_challenge:challenge,code_challenge_method:'S256'}))auth.searchParams.set(k,v);if(registration)auth.searchParams.set('prompt','create');const names=cookieNames(config.appOrigin);return new Response(null,{status:302,headers:{location:auth.toString(),'set-cookie':cookie(names.flow,state,{maxAge:FLOW_SECONDS,path:'/',secure:names.secure,httpOnly:true,sameSite:'Lax'}),'cache-control':'no-store'}});}
  async function callback(request,env,store){
    const config=authConfig(env,request.url);if(config.mode!=='kinde')fail('KINDE_NOT_CONFIGURED',503);
    const url=new URL(request.url),names=cookieNames(config.appOrigin),state=url.searchParams.get('state'),code=url.searchParams.get('code'),flowCookie=parseCookies(request.headers.get('cookie'))[names.flow];
    if(url.searchParams.get('error'))fail('KINDE_AUTH_CANCELLED',401);if(!state||!code||!flowCookie||state!==flowCookie)fail('OAUTH_STATE_INVALID',401);
    const row=await store.consumeFlow(await sha256Hex(state),Date.now());if(!row)fail('OAUTH_STATE_INVALID',401);
    const flow=await authStage('OAUTH_FLOW_DECRYPT_FAILED',()=>decryptJson(row.flow_cipher,config.sessionKey));
    let tokens=await authStage('KINDE_TOKEN_EXCHANGE_FAILED',()=>tokenRequest(fetcher,config,{grant_type:'authorization_code',client_id:config.clientId,client_secret:config.clientSecret,redirect_uri:config.redirectUri,code,code_verifier:flow.verifier}));
    if(typeof tokens.refresh_token!=='string'||!tokens.refresh_token)fail('KINDE_REFRESH_TOKEN_REQUIRED',502);
    const verified=rememberVerifiedAccess(tokens,config,await authStage('KINDE_TOKEN_VERIFICATION_FAILED',()=>verifyTokens({tokens,config,nonce:flow.nonce,requireId:true})));
    tokens=attachVerifiedAccess(tokens,config,verified);
    const rawSession=randomToken(),csrf=randomToken(),now=Date.now(),expires=Math.min(now+SESSION_SECONDS*1000,now+7*DAY);
    const[tokenCipher,sessionHash,csrfHash]=await Promise.all([authStage('SESSION_TOKEN_ENCRYPT_FAILED',()=>encryptJson(tokens,config.sessionKey)),sha256Hex(rawSession),sha256Hex(csrf)]);
    await authStage('SESSION_PERSIST_FAILED',()=>store.createSession({session_hash:sessionHash,user_sub:verified.sub,auth_mode:'kinde',csrf_hash:csrfHash,token_cipher:tokenCipher,created_at:now,expires_at:expires}));
    const headers=new Headers({location:`${config.appOrigin}${safeReturnTo(flow.return_to)}`,'cache-control':'no-store'});headers.append('set-cookie',cookie(names.session,rawSession,{maxAge:SESSION_SECONDS,path:'/',secure:names.secure,httpOnly:true,sameSite:'Lax'}));headers.append('set-cookie',cookie(names.flow,'',{maxAge:0,path:'/',secure:names.secure,httpOnly:true,sameSite:'Lax'}));return new Response(null,{status:302,headers});
  }
  async function controlledLogin(request,env,store){const config=authConfig(env,request.url);if(config.mode!=='controlled'||!isLoopback(config.appOrigin)||new URL(request.url).origin!==config.appOrigin)fail('CONTROLLED_AUTH_DISABLED',404);originGuard(request,config);const raw=randomToken(),csrf=randomToken(),now=Date.now(),[sessionHash,csrfHash]=await Promise.all([sha256Hex(raw),sha256Hex(csrf)]);await store.createSession({session_hash:sessionHash,user_sub:`controlled:${randomToken(8)}`,auth_mode:'controlled',csrf_hash:csrfHash,token_cipher:null,created_at:now,expires_at:now+3600000});const names=cookieNames(config.appOrigin);return{response:new Response(JSON.stringify({authenticated:true,mode:'controlled_local_only',csrf_token:csrf,real_email_verified:false,real_ai_enabled:false}),{status:200,headers:{'content-type':'application/json;charset=utf-8','cache-control':'no-store','set-cookie':cookie(names.session,raw,{maxAge:3600,path:'/',secure:false,httpOnly:true,sameSite:'Strict'})}})};}
  async function session(request,env,store,{requireCsrf=false}={}){
    const config=authConfig(env,request.url),names=cookieNames(config.appOrigin),raw=parseCookies(request.headers.get('cookie'))[names.session];if(!raw)fail('AUTH_REQUIRED',401);
    let csrf=null;if(requireCsrf){originGuard(request,config);csrf=request.headers.get('x-csrf-token');if(!csrf)fail('CSRF_REJECTED',403);}
    const[hash,csrfHash]=await Promise.all([sha256Hex(raw),csrf?sha256Hex(csrf):null]);let row=await store.getSession(hash);const now=Date.now();
    if(!row||row.revoked_at||row.expires_at<=now)fail('AUTH_REQUIRED',401);if(requireCsrf&&csrfHash!==row.csrf_hash)fail('CSRF_REJECTED',403);
    if(row.auth_mode==='controlled'){if(config.mode!=='controlled'||!isLoopback(config.appOrigin))fail('AUTH_REQUIRED',401);return{row,config,csrf:null};}
    if(config.mode!=='kinde'||!row.token_cipher)fail('AUTH_REQUIRED',401);
    let tokens=await decryptJson(row.token_cipher,config.sessionKey),verified;
    try{
      verified=readVerifiedAccess(tokens,config,row);
      if(!verified){verified=await verifyStoredAccess(tokens,config);tokens=await persistVerifiedAccess(store,row,hash,tokens,config,verified);}
    }catch(e){
      if(e.code!=='ERR_JWT_EXPIRED')throw e;
      if(row.refresh_state&&row.refresh_state!=='idle')fail(row.refresh_state==='refreshing'?'SESSION_REFRESH_IN_PROGRESS':row.refresh_state==='outcome_unknown'?'SESSION_REFRESH_OUTCOME_UNKNOWN':'SESSION_REFRESH_FAILED',503);
      const tokenVersion=Number(row.token_version||0),owner=randomToken(18);
      if(!await store.claimSessionRefresh(hash,tokenVersion,owner,now)){
        const latest=await store.getSession(hash);
        if(Number(latest?.token_version||0)>tokenVersion&&latest?.refresh_state==='idle'){
          row=latest;tokens=await decryptJson(row.token_cipher,config.sessionKey);verified=readVerifiedAccess(tokens,config,row);
          if(!verified){verified=await verifyStoredAccess(tokens,config);tokens=await persistVerifiedAccess(store,row,hash,tokens,config,verified);}
        }else fail(latest?.refresh_state==='outcome_unknown'?'SESSION_REFRESH_OUTCOME_UNKNOWN':'SESSION_REFRESH_IN_PROGRESS',503);
      }else{
        let responseReceived=false;
        try{
          const refreshed=await tokenRequest(fetcher,config,{grant_type:'refresh_token',client_id:config.clientId,client_secret:config.clientSecret,refresh_token:tokens.refresh_token});responseReceived=true;
          tokens={...tokens,...refreshed};verified=rememberVerifiedAccess(tokens,config,await verifyTokens({tokens,config}));tokens=attachVerifiedAccess(tokens,config,verified);
          const cipher=await encryptJson(tokens,config.sessionKey);if(!await store.completeSessionRefresh(hash,tokenVersion,owner,cipher,Date.now()))fail('SESSION_REFRESH_COMMIT_FAILED',503);
          row={...row,token_cipher:cipher,token_version:tokenVersion+1,refresh_state:'idle',refresh_owner:null};
        }catch(refreshError){
          const uncertain=responseReceived||['TimeoutError','AbortError'].includes(refreshError?.name)||refreshError instanceof TypeError;
          await store.failSessionRefresh(hash,tokenVersion,owner,uncertain?'outcome_unknown':'failed',String(refreshError?.code||'SESSION_REFRESH_FAILED').slice(0,80),Date.now()).catch(()=>{});
          if(uncertain)fail('SESSION_REFRESH_OUTCOME_UNKNOWN',503);throw refreshError;
        }
      }
    }
    if(verified.sub!==row.user_sub)fail('SESSION_SUBJECT_MISMATCH',401);return{row,config,tokens,verified,session_hash:hash};
  }
  async function describe(request,env,store){try{const auth=await session(request,env,store);const csrf=randomToken(),csrfHash=await sha256Hex(csrf),execution=auth.row.auth_mode==='kinde'&&['preview_mock','paid'].includes(env.AI_EXECUTION_MODE)?env.AI_EXECUTION_MODE:auth.row.auth_mode==='controlled'?'controlled':'disabled';await store.updateSession({...auth.row,session_hash:auth.row.session_hash,csrf_hash:csrfHash,last_seen_at:Date.now(),expires_at:auth.row.expires_at});return{authenticated:true,mode:auth.row.auth_mode==='kinde'?'kinde_bff':'controlled_local_only',real_email_verified:auth.row.auth_mode==='kinde',real_ai_enabled:execution==='paid',ai_execution_mode:execution,csrf_token:csrf,expires_at:auth.row.expires_at};}catch(e){if(e.code==='AUTH_REQUIRED')return{authenticated:false,mode:authConfig(env,request.url).mode,real_email_verified:false,real_ai_enabled:false,ai_execution_mode:'disabled'};throw e;}}
  async function logout(request,env,store){const auth=await session(request,env,store,{requireCsrf:true}),now=Date.now();await store.revokeSession(auth.row.session_hash,now);if(auth.row.auth_mode==='kinde'&&auth.tokens?.refresh_token){try{await fetcher(`${auth.config.issuer}/oauth2/revoke`,{method:'POST',redirect:'error',headers:{'content-type':'application/x-www-form-urlencoded'},body:bearerForm({token:auth.tokens.refresh_token,client_id:auth.config.clientId,client_secret:auth.config.clientSecret}),signal:AbortSignal.timeout(10000)});}catch{/* Local revocation is authoritative for DramaGo even if Kinde is unavailable. */}}const names=cookieNames(auth.config.appOrigin),logoutUrl=auth.row.auth_mode==='kinde'?`${auth.config.issuer}/logout?redirect=${encodeURIComponent(auth.config.appOrigin)}`:null;return new Response(JSON.stringify({authenticated:false,logout_url:logoutUrl}),{headers:{'content-type':'application/json;charset=utf-8','cache-control':'no-store','set-cookie':cookie(names.session,'',{maxAge:0,path:'/',secure:names.secure,httpOnly:true,sameSite:'Lax'})}});}
  return{start,callback,controlledLogin,session,describe,logout};
}
