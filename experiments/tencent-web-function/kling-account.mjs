import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {link,lstat,mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises';
import {isIP} from 'node:net';
import path from 'node:path';
import {promisify} from 'node:util';
import {KLING_RESOURCE,problem,webAuthorization} from './kling-account-oauth.mjs';

const exec=promisify(execFile);
const REF_MODEL='kling-video-v3_0_omni';
const REF_LIMIT=4;
const REF_ERROR='KLING_REFERENCE_MODE_UNAVAILABLE';
const IMAGE_BYTES=16*1024*1024;
function normalizeModels(capabilities,tool){
  const group=(capabilities?.availableModels??capabilities?.available_models)?.[tool];
  const list=Array.isArray(group)?group:group?.models;
  if(!Array.isArray(list))return [];
  return list.flatMap(m=>{
    if(typeof m?.model!=='string')return [];
    const item={model:m.model,alias:m.alias??null,arguments:(Array.isArray(m.arguments)?m.arguments:[]).map(a=>({
      name:a.name,required:a.required===true,...(a.allowedValues?{allowedValues:a.allowedValues}:{}),
      ...(a.default!==undefined?{default:a.default}:{})}))};
    if(tool!=='omni_ref_video')return [item];
    if(m.model!==REF_MODEL || !Array.isArray(m.inputs) || m.inputs.some(i=>i.required&&!/^image_[1-4]$/.test(i.name)))return [];
    let n=0;while(n<REF_LIMIT && m.inputs.some(i=>i.name==='image_'+(n+1)))n++;
    return n?[{...item,maxReferenceImages:n}]:[];
  });
}
function approvedHosts(extra){
  const hosts=new Set(['klingai.com']);
  for(const entry of String(extra||'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean)){
    if(!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(entry)||
        isIP(entry)||entry.endsWith('.localhost')||entry.endsWith('.local')||entry.endsWith('.internal'))return null;
    hosts.add(entry);
  }
  return hosts;
}
function trustedUrl(value,hosts){
  let u;try{u=new URL(value);}catch{throw problem('KLING_REFERENCE_HOST_NOT_ALLOWED');}
  if(u.protocol!=='https:'||u.username||u.password||u.port||u.hash||!hosts?.has(u.hostname))throw problem('KLING_REFERENCE_HOST_NOT_ALLOWED');
  return u.href;
}
async function loadReference(ref,index){
  if(!ref||typeof ref.path!=='string'||!path.isAbsolute(ref.path)||!['image/jpeg','image/png'].includes(ref.contentType)||
      !Number.isSafeInteger(ref.size)||ref.size<8||ref.size>IMAGE_BYTES)throw problem('KLING_REFERENCE_INVALID');
  const st=await lstat(ref.path);
  if(!st.isFile()||st.size!==ref.size||st.isSymbolicLink())throw problem('KLING_REFERENCE_INVALID');
  const bytes=await readFile(ref.path);
  const png=ref.contentType==='image/png';
  if(bytes.length!==ref.size || (png?!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])) :
    bytes[0]!==255 || bytes[1]!==216 || bytes[2]!==255))throw problem('KLING_REFERENCE_INVALID');
  return {bytes,type:ref.contentType,filename:'reference-'+(index+1)+(png?'.png':'.jpg')};
}
function ownerKey(owner){if(typeof owner!=='string'||!/^[a-f0-9]{64}$/.test(owner))throw problem('KLING_ACCOUNT_OWNER_INVALID');return owner;}
function unpack(obj){
  if(obj?.isError || obj?.ok===false || obj?.error)throw problem('KLING_PROVIDER_ERROR');
  if(obj?.structuredContent)return unpack(obj.structuredContent);
  if(Array.isArray(obj?.content)){
    for(const entry of obj.content){if(entry?.type==='text'){let text;try{text=JSON.parse(entry.text);}catch{continue;}return unpack(text);}}
  }
  if(obj?.body)return unpack(obj.body);
  if(obj?.data)return unpack(obj.data);
  return obj;
}
const isLoopback=origin=>{try{const u=new URL(origin);return ['http:','https:'].includes(u.protocol)&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)&&u.origin===origin;}catch{return false;}};
const ownFile=async p=>{
  try{const s=await lstat(p);return s.isFile()&&!s.isSymbolicLink();}
  catch(e){if(e.code==='ENOENT')return false;throw e;}
};
async function nativeCli({cli,home,command,args}){
  const childEnv={KLING_HOME:home,KLING_NONINTERACTIVE:'1',HOME:home,USERPROFILE:home};
  for(const k of ['SystemRoot','TEMP','TMP','PATH','LANG'])if(process.env[k])childEnv[k]=process.env[k];
  try{
    const {stdout}=await exec(process.execPath,[cli,command,...args,'--quiet'],{env:childEnv,cwd:home,
      timeout:90_000,windowsHide:true,encoding:'utf8',maxBuffer:4*1024*1024});
    return unpack(JSON.parse(stdout));
  }catch(e){
    const raw=String(e.stdout||'')+' '+String(e.stderr||'');
    throw problem(/unauthorized|not logged in|authentication required|401|未登录/i.test(raw)?'KLING_AUTH_REQUIRED':'KLING_PROVIDER_ERROR');
  }
}
async function rpcResult(res,id){
  if(!res.ok)throw problem(res.status===401?'KLING_AUTH_REQUIRED':'KLING_PROVIDER_ERROR');
  const type=res.headers.get('content-type')||'';
  if(!type.includes('text/event-stream')){
    const body=await res.json();
    if(body.error || body.id!==id)throw problem('KLING_PROVIDER_ERROR');return body.result;
  }
  const reader=res.body.getReader(),decoder=new TextDecoder();let text='',total=0;
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      total+=value.length;if(total>4*1024*1024)throw problem('KLING_PROVIDER_ERROR');
      text+=decoder.decode(value,{stream:true});let match;
      while((match=/\r?\n\r?\n/.exec(text))){
        const lines=text.slice(0,match.index).split(/\r?\n/);text=text.slice(match.index+match[0].length);
        const data=lines.filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n');
        if(!data)continue;
        const msg=JSON.parse(data);if(msg.id!==id)continue;
        if(msg.error)throw problem('KLING_PROVIDER_ERROR');return msg.result;
      }
    }
    throw problem('KLING_PROVIDER_ERROR');
  }finally{await reader.cancel().catch(()=>{});}
}
async function mcpCall(fetchImpl,token,tool,args){
  const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+token};
  const send=(message)=>fetchImpl(KLING_RESOURCE,{method:'POST',redirect:'error',headers:{...headers},signal:AbortSignal.timeout(35_000),
    body:JSON.stringify({jsonrpc:'2.0',...message})});
  const initialized=await send({id:1,method:'initialize',params:{
    protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'DramaGo',version:'1.0'}}});
  const info=await rpcResult(initialized,1);if(typeof info?.protocolVersion!=='string')throw problem('KLING_PROVIDER_ERROR');
  headers['MCP-Protocol-Version']=info.protocolVersion;
  const sid=initialized.headers.get('Mcp-Session-Id');if(sid)headers['Mcp-Session-Id']=sid;
  try{
    const ack=await send({method:'notifications/initialized'});
    if(!ack.ok)throw problem('KLING_PROVIDER_ERROR');await ack.body?.cancel();
    return unpack(await rpcResult(await send({id:2,method:'tools/call',params:{name:tool,arguments:args}}),2));
  }finally{
    if(sid)await fetchImpl(KLING_RESOURCE,{method:'DELETE',redirect:'error',headers,signal:AbortSignal.timeout(3000)})
      .then(r=>r.body?.cancel()).catch(()=>{});
  }
}
function safeId(value){return typeof value==='string' && /^[A-Za-z0-9_+/=-]{1,1000}$/.test(value) && !value.startsWith('-');}
function accountBinding(owner,data){
  const id=data?.userId??data?.user_id;
  if(!(typeof id==='string'&&id.trim()&&id.length<=256) && !(Number.isSafeInteger(id)&&id>0))return null;
  return createHash('sha256').update('DramaGo/kling-cn/'+owner+'/'+String(id)).digest('hex');
}
function receipt(raw,expected=null){
  const id=raw?.generationId??raw?.generation_id;if(!safeId(id) || (expected&&expected!==id))throw problem('KLING_PROVIDER_ERROR');
  const state=String(raw.status??'submitted'),result={generationId:id,status:/^[a-z_]{1,50}$/i.test(state)?state:'unknown'};
  const credits=raw.creditsConsumed??raw.credits_consumed;
  if(typeof credits==='number'&&Number.isFinite(credits)&&credits>=0)result.creditsConsumed=credits;
  const work=raw.works?.find(w=>w.url&&(!w.contentType||/video/i.test(w.contentType)));
  if(expected&&work&&/^https:\/\//i.test(work.url))result.outputUrl=work.url;
  return result;
}

export function createKlingAccountAdapter({env={},fetchImpl=fetch,run=nativeCli,now=Date.now}={}){
  const requested=env.DRAMAGO_KLING_MODE,root=env.DRAMAGO_KLING_DATA_DIR,cli=env.DRAMAGO_KLING_CLI_PATH;
  const web=webAuthorization({env,fetchImpl,now});
  const uploadHosts=approvedHosts(env.DRAMAGO_KLING_REFERENCE_UPLOAD_HOSTS);
  const mediaHosts=approvedHosts(env.DRAMAGO_KLING_REFERENCE_MEDIA_HOSTS);
  const supportsReferences=mode=>mode==='web_oauth'?Boolean(uploadHosts&&mediaHosts):['cli','local_preview'].includes(mode);
  const cliOK=Boolean(cli&&path.isAbsolute(cli));
  async function modeFor(owner){
    ownerKey(owner);
    if(requested==='web_oauth' && await web.available())return 'web_oauth';
    if(requested==='cli'&&cliOK&&root&&path.isAbsolute(root))return 'cli';
    if(requested==='local_preview'&&cliOK&&isLoopback(env.DRAMAGO_PUBLIC_ORIGIN)&&owner===env.DRAMAGO_KLING_LOCAL_OWNER&&
       env.DRAMAGO_KLING_LOCAL_HOME&&path.isAbsolute(env.DRAMAGO_KLING_LOCAL_HOME))return 'local_preview';
    return 'unavailable';
  }
  const homeFor=(mode,owner)=>mode==='local_preview'?env.DRAMAGO_KLING_LOCAL_HOME:path.join(root,'cli-accounts',owner);
  async function usableCliHome(home){
    // A shared legacy credential file would be migrated by the CLI. Never start that binary if one exists.
    if(await ownFile(path.resolve(cli,'../../.credentials')))throw problem('KLING_CLI_SHARED_CREDENTIALS_DETECTED');
    if(!await ownFile(path.join(home,'.credentials')))return false;
    if(path.normalize(await realpath(home))!==path.normalize(path.resolve(home)))throw problem('KLING_CLI_HOME_NOT_PRIVATE');
    return true;
  }
  async function connection(owner){
    const mode=await modeFor(owner),canConnect=mode==='web_oauth';
    const connected=canConnect?await web.connected(owner):mode!=='unavailable'&&await usableCliHome(homeFor(mode,owner));
    return {connected:Boolean(connected),mode,canConnect};
  }
  async function call(owner,tool,args,cliCmd,cliArgs=[],pinned=null){
    const mode=await modeFor(owner);
    try{
      if(mode==='web_oauth')return await mcpCall(fetchImpl,pinned?.token??await web.token(owner),tool,args);
      if(mode==='unavailable')throw problem('KLING_UNAVAILABLE');
      if(mode==='local_preview'&&['text_to_video','omni_ref_video','file_upload'].includes(tool)&&env.DRAMAGO_KLING_LOCAL_GENERATION!=='approved')throw problem('KLING_LOCAL_READ_ONLY');
      const home=pinned?.home??homeFor(mode,owner);if(!await usableCliHome(home))throw problem('KLING_NOT_CONNECTED');
      return unpack(await run({cli,home,command:cliCmd,args:cliArgs}));
    }catch(e){if(typeof e.code==='string'&&e.code.startsWith('KLING_'))throw e;throw problem('KLING_PROVIDER_ERROR');}
  }
  async function uploadReference(owner,pinned,image){
    const ticket=await call(owner,'file_upload',{filename:image.filename,contentType:image.type,size:image.bytes.length},null,[],pinned);
    const url=trustedUrl(ticket?.uploadUrl??ticket?.upload_url,uploadHosts);
    const expiration=Number(ticket.expireAt??ticket.expire_at);
    if(typeof ticket.ticket!=='string'||!ticket.ticket||ticket.ticket.length>10000||
        (Number.isFinite(expiration)&&(expiration<1e12?expiration*1000:expiration)<=now()))throw problem('KLING_REFERENCE_TICKET_INVALID');
    const form=new FormData();form.append('ticket',ticket.ticket);form.append('file',new Blob([image.bytes],{type:image.type}),image.filename);
    let body;
    try{
      const res=await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),body:form});
      if(!res.ok)throw Error();body=await res.json();
    }catch{throw problem('KLING_REFERENCE_UPLOAD_FAILED');}
    for(const item of [body,body?.data,body?.resource,body?.result]){
      const media=item?.url??item?.fileUrl??item?.file_url??item?.resourceUrl??item?.resource_url;
      if(media)return trustedUrl(media,mediaHosts);
    }
    throw problem('KLING_REFERENCE_UPLOAD_FAILED');
  }
  async function boundCall(owner,expected,fn){
    if(typeof expected!=='string'||!/^[a-f0-9]{64}$/.test(expected))throw problem('KLING_ACCOUNT_BINDING_REQUIRED');
    const mode=await modeFor(owner);
    const verify=async pinned=>{
      const info=await call(owner,'query_membership_and_credits',{},'account',[],pinned);
      if(accountBinding(owner,info)!==expected)throw problem('KLING_ACCOUNT_CHANGED');
      return fn(pinned);
    };
    if(mode==='web_oauth')return verify({token:await web.token(owner)});
    if(mode==='unavailable')throw problem('KLING_UNAVAILABLE');
    const source=homeFor(mode,owner);
    if(!await usableCliHome(source))throw problem('KLING_NOT_CONNECTED');
    // Let the official CLI refresh its real store first. Pin one credential inode for the
    // subsequent identity check and use; a concurrent operator login replaces the live file.
    await call(owner,'query_membership_and_credits',{},'account');
    const home=await mkdtemp(path.join(source,'dramago-session-'));
    try{
      await link(path.join(source,'.credentials'),path.join(home,'.credentials'));
      return await verify({home});
    }finally{
      if(path.dirname(path.resolve(home))===path.resolve(source)&&path.basename(home).startsWith('dramago-session-'))
        await rm(home,{force:true,recursive:true});
    }
  }
  const webOnly=async owner=>{if(await modeFor(owner)!=='web_oauth')throw problem('KLING_OAUTH_NOT_AVAILABLE');};
  return {
    connection,
    async begin(owner){await webOnly(owner);return web.begin(owner);},
    async complete(owner,res){await webOnly(owner);return web.complete(owner,res);},
    async disconnect(owner){await webOnly(owner);return web.disconnect(owner);},
    async account(owner){
      const info=await connection(owner),out={...info,balance:null,accountBinding:null,checkedAt:new Date(now()).toISOString()};
      if(!info.connected)return out;
      const data=await call(owner,'query_membership_and_credits',{},'account');
      out.accountBinding=accountBinding(owner,data);
      const raw=data?.availableRemainCredits??data?.available_remain_credits;
      if(raw!==undefined&&raw!==null&&String(raw).trim()!==''&&Number.isFinite(Number(raw))&&Number(raw)>=0)out.balance=Number(raw);
      const tier=data?.membershipType??data?.membership_type;
      if(typeof tier==='string'&&/^[a-z0-9_-]{1,32}$/i.test(tier))out.membership=tier;
      return out;
    },
    async capabilities(owner){
      const mode=await modeFor(owner);
      const data=await call(owner,'who_am_i',{tools:['text_to_video','omni_ref_video']},'who_am_i');
      return {models:normalizeModels(data,'text_to_video'),
        referenceModels:supportsReferences(mode)?normalizeModels(data,'omni_ref_video'):[]};
    },
    async submit(owner,{model,prompt,arguments:values={},referenceFiles=[]}={},expectedBinding){
      if(!Array.isArray(referenceFiles)||referenceFiles.length>REF_LIMIT)throw problem('KLING_REFERENCE_INVALID');
      if(typeof model!=='string'||!/^[a-z0-9][\w.-]{1,100}$/i.test(model)||typeof prompt!=='string'||!prompt.trim()||
          prompt.length>10000||prompt.startsWith('-')||!values||typeof values!=='object'||Array.isArray(values))throw problem('KLING_REQUEST_INVALID');
      const args=[{name:'prompt',value:prompt}], flags=['--model',model];
      for(const [name,v] of Object.entries(values)){
        if(!['duration','aspectRatio','aspect_ratio','resolution','enableAudio','enable_audio','hdr','mode','sound','multiShot','shotType','negativePrompt'].includes(name)||
          !['number','boolean','string'].includes(typeof v)||String(v).length>200||String(v).startsWith('-'))throw problem('KLING_REQUEST_INVALID');
        const wireName=({aspectRatio:'aspect_ratio',enableAudio:'enable_audio'})[name]||name;
        if(args.some(a=>a.name===wireName))throw problem('KLING_REQUEST_INVALID');
        args.push({name:wireName,value:String(v)});flags.push('--'+wireName.replace(/_([a-z])/g,(_,c)=>c.toUpperCase()),String(v));
      }
      const mode=await modeFor(owner);
      if(mode==='local_preview'&&env.DRAMAGO_KLING_LOCAL_GENERATION!=='approved')throw problem('KLING_LOCAL_READ_ONLY');
      if(referenceFiles.length && (model!==REF_MODEL||!supportsReferences(mode)))throw problem(REF_ERROR);
      return boundCall(owner,expectedBinding,async pinned=>{
        if(!referenceFiles.length)return receipt(await call(owner,'text_to_video',
          {model,arguments:args,inputs:[]},'text_to_video',[...flags,prompt],pinned));
        const available=await call(owner,'who_am_i',{tools:['omni_ref_video']},'who_am_i',[],pinned);
        const supported=normalizeModels(available,'omni_ref_video').find(m=>m.model===model);
        if(!supported||supported.maxReferenceImages<referenceFiles.length)throw problem(REF_ERROR);
        const images=await Promise.all(referenceFiles.map(loadReference));
        const inputs=[];
        for(const [i,image] of images.entries()){
          if(mode==='web_oauth'){
            const url=await uploadReference(owner,pinned,image);
            inputs.push({name:'image_'+(i+1),inputType:'URL',url});
          }else{
            // The official regional CLI performs the first-party ticket exchange and actual upload.
            const local=path.join(pinned.home,image.filename);
            await writeFile(local,image.bytes,{flag:'wx',mode:0o600});flags.push('--image',local);
          }
        }
        return receipt(await call(owner,'omni_ref_video',{model,arguments:args,inputs},'omni_ref_video',[...flags,prompt],pinned));
      });
    },
    async query(owner,id,expectedBinding){
      if(!safeId(id))throw problem('KLING_REQUEST_INVALID');
      return boundCall(owner,expectedBinding,async pinned=>receipt(await call(owner,'query_tasks',
        {generationId:id},'query_tasks',[id],pinned),id));
    }
  };
}
