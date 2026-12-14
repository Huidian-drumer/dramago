import {createCipheriv,createDecipheriv,createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdir,readFile,readdir,rename,unlink,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';

// Published by https://klingai.com/.well-known/oauth-authorization-server/auth
export const KLING_RESOURCE='https://klingai.com/mcp';
const issuer='https://klingai.com/auth';
const scope='generation.read account.credit.read generation.create';
export function problem(code){return Object.assign(new Error(code),{code});}
const digest=v=>createHash('sha256').update(v).digest('base64url');
const random=()=>randomBytes(32).toString('base64url');
const originOf=env=>{
  let u;try{u=new URL(env.DRAMAGO_PUBLIC_ORIGIN);}catch{return null;}
  return u.protocol==='https:' && u.origin===env.DRAMAGO_PUBLIC_ORIGIN ? u.origin:null;
};
export const callbackURL=env=>originOf(env)?originOf(env)+'/api/production/kling/callback':null;

// Windows can briefly deny a rename/delete while another worker has the file open for a read.
async function fileOperation(operation){
  for(let attempt=0;;attempt++){
    try{return await operation();}
    catch(e){if(process.platform!=='win32'||attempt===8||!['EPERM','EBUSY','EACCES'].includes(e.code))throw e;}
    await sleep(10*(attempt+1));
  }
}
async function atomic(file,data){
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{await writeFile(tmp,data,{mode:0o600,flag:'wx'});await fileOperation(()=>rename(tmp,file));}
  finally{await unlink(tmp).catch(()=>{});}
}
async function maybeRead(file){
  try{return await fileOperation(()=>readFile(file,'utf8'));}
  catch(e){if(e.code==='ENOENT')return null;throw e;}
}
async function locked(dir,fn){
  // Per-process bakery tickets on one private host. A crashed worker cannot block token renewal forever.
  const name='ticket-'+process.pid+'-'+randomUUID(),ticket=path.join(dir,name);
  await mkdir(dir,{recursive:true,mode:0o700});
  const tickets=async()=>{
    const items=[];
    for(const entry of await readdir(dir)){
      const m=/^ticket-(\d+)-[a-f0-9-]{36}$/.exec(entry);if(!m)continue;
      const file=path.join(dir,entry);
      try{process.kill(Number(m[1]),0);}catch(e){if(e.code==='ESRCH'){await unlink(file).catch(()=>{});continue;}}
      const n=await maybeRead(file);if(n!==null)items.push({name:entry,turn:Number(n)});
    }
    return items;
  };
  await atomic(ticket,'0');
  try{
    const turn=1+Math.max(0,...(await tickets()).map(item=>item.turn));await atomic(ticket,String(turn));
    for(let i=0;i<420;i++){
      const blocked=(await tickets()).some(t=>t.name!==name&&(t.turn<turn||(t.turn===turn&&t.name<name)));
      if(!blocked)return await fn();
      await sleep(50);
    }
    throw problem('KLING_AUTH_BUSY');
  }finally{await fileOperation(()=>unlink(ticket)).catch(e=>{if(e.code!=='ENOENT')throw e;});}
}
function crypt(key,ad,value,decrypt=false){
  if(!decrypt){
    const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(ad));const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64');
  }
  try{
    const raw=Buffer.from(value,'base64'),cipher=createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
    cipher.setAAD(Buffer.from(ad));cipher.setAuthTag(raw.subarray(12,28));
    return JSON.parse(Buffer.concat([cipher.update(raw.subarray(28)),cipher.final()]).toString());
  }catch{throw problem('KLING_PRIVATE_STATE_INVALID');}
}
async function exchange(fetchImpl,fields,now,previous=null){
  let r;try{r=await fetchImpl(issuer+'/token',{method:'POST',redirect:'error',signal:AbortSignal.timeout(18000),
    headers:{'Content-Type':'application/x-www-form-urlencoded',accept:'application/json'},body:new URLSearchParams(fields)});
  }catch{throw problem('KLING_PROVIDER_ERROR');}
  const body=await r.json().catch(()=>({}));
  if(!r.ok || typeof body.access_token!=='string' || !body.access_token || String(body.token_type||'bearer').toLowerCase()!=='bearer')
    throw problem(body.error==='invalid_grant'?'KLING_AUTH_REQUIRED':'KLING_PROVIDER_ERROR');
  const sec=Number(body.expires_in);
  return {access:body.access_token,refresh:typeof body.refresh_token==='string'?body.refresh_token:previous?.refresh||null,
    expires:Number.isFinite(sec)&&sec>0?now()+sec*1000:now()+300_000};
}

export function webAuthorization({env,fetchImpl=fetch,now=Date.now}){
  const root=env.DRAMAGO_KLING_DATA_DIR,callback=callbackURL(env),key=Buffer.from(env.DRAMAGO_KLING_SEAL_KEY||'','base64');
  const configured=Boolean(root&&path.isAbsolute(root)&&callback&&key.length===32);
  const client=async()=>configured?(env.DRAMAGO_KLING_CLIENT_ID || (await maybeRead(path.join(root,'web-client-id')))?.trim() || null):null;
  function directory(owner){if(!/^[0-9a-f]{64}$/.test(owner))throw problem('KLING_ACCOUNT_OWNER_INVALID');return path.join(root,'web-accounts',owner);}
  async function withOwner(owner,fn){
    const id=await client();if(!id)throw problem('KLING_UNAVAILABLE');const dir=directory(owner);
    return locked(dir,async()=>{
      const aad=name=>[id,callback,owner,name].join('|');
      const get=async name=>{const enc=await maybeRead(path.join(dir,name));return enc&&crypt(key,aad(name),enc,true);};
      const put=(name,data)=>atomic(path.join(dir,name),crypt(key,aad(name),data));
      const drop=name=>unlink(path.join(dir,name)).catch(e=>{if(e.code!=='ENOENT')throw e;});
      return fn({id,get,put,drop});
    });
  }
  return {
    available:async()=>Boolean(await client()),
    connected:async owner=>Boolean(await client() && await maybeRead(path.join(directory(owner),'tokens'))),
    begin:owner=>withOwner(owner,async({id,put})=>{
      const state=random(),verifier=random();
      await put('pending',{state,verifier,deadline:now()+600_000});
      const url=new URL(issuer+'/authorize');url.search=new URLSearchParams({
        client_id:id,redirect_uri:callback,response_type:'code',state,scope,resource:KLING_RESOURCE,
        code_challenge:digest(verifier),code_challenge_method:'S256'});
      return {authorizationUrl:url.href};
    }),
    complete:(owner,{code,state}={})=>withOwner(owner,async({id,get,put,drop})=>{
      const p=await get('pending');
      if(typeof code!=='string'||!code||code.length>4096||!p||p.state!==state||p.deadline<=now())throw problem('KLING_OAUTH_STATE_INVALID');
      await drop('pending');
      const t=await exchange(fetchImpl,{grant_type:'authorization_code',code,client_id:id,redirect_uri:callback,
        code_verifier:p.verifier,resource:KLING_RESOURCE},now);
      await put('tokens',t);return {connected:true};
    }),
    token:owner=>withOwner(owner,async({id,get,put,drop})=>{
      const prev=await get('tokens');if(!prev)throw problem('KLING_NOT_CONNECTED');
      if(prev.expires>now()+30000)return prev.access;
      if(!prev.refresh){await drop('tokens');throw problem('KLING_AUTH_REQUIRED');}
      try{
        const t=await exchange(fetchImpl,{grant_type:'refresh_token',refresh_token:prev.refresh,client_id:id,resource:KLING_RESOURCE},now,prev);
        await put('tokens',t);return t.access;
      }catch(e){if(e.code==='KLING_AUTH_REQUIRED')await drop('tokens');throw e;}
    }),
    disconnect:owner=>withOwner(owner,async({id,get,drop})=>{
      const tokens=await get('tokens');await drop('pending');await drop('tokens');
      if(!tokens)return {connected:false};
      const token=tokens.refresh||tokens.access;
      const providerRevoked=await fetchImpl(issuer+'/revoke',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
        headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({client_id:id,token,
          token_type_hint:tokens.refresh?'refresh_token':'access_token'})}).then(r=>r.ok,()=>false);
      return {connected:false,providerRevoked};
    })
  };
}

// Explicit administrator command; never auto-register a public application on an ordinary request.
export async function registerKlingClient(env,fetchImpl=fetch){
  const root=env.DRAMAGO_KLING_DATA_DIR,redirect=callbackURL(env);
  if(!root || !path.isAbsolute(root) || !redirect)throw problem('KLING_OAUTH_CONFIG_REQUIRED');
  return locked(root,async()=>{
    const file=path.join(root,'web-client-id');
    if(env.DRAMAGO_KLING_CLIENT_ID || await maybeRead(file))return {registered:true,redirect};
    const r=await fetchImpl(issuer+'/register',{method:'POST',redirect:'error',signal:AbortSignal.timeout(18000),
      headers:{'Content-Type':'application/json'},body:JSON.stringify({client_name:'DramaGo',redirect_uris:[redirect],
        grant_types:['authorization_code','refresh_token'],response_types:['code'],token_endpoint_auth_method:'none',scope})});
    const response=await r.json().catch(()=>({}));
    if(!r.ok || typeof response.client_id!=='string' || !response.client_id || response.client_secret ||
        !response.redirect_uris?.includes(redirect))throw problem('KLING_WEB_CLIENT_REGISTRATION_NOT_ACCEPTED');
    await atomic(file,response.client_id);return {registered:true,redirect};
  });
}
if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  if(process.argv[2]!=='--register-site-client'){console.error('Requires --register-site-client');process.exitCode=1;}
  else registerKlingClient(process.env).then(result=>console.log(JSON.stringify(result))).catch(e=>{console.error(e.code||'KLING_REGISTRATION_FAILED');process.exitCode=1;});
}
