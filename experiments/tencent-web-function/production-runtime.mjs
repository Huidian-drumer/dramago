import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {createKlingAccountAdapter} from './kling-account.mjs';
import {createProductionJobs} from './production-jobs.mjs';
import {createReferenceStore} from './production-references.mjs';
import {quoteProduction} from '../../browser-local/production-pricing.mjs';

const json=(value,status=200)=>Response.json(value,{status,headers:{'cache-control':'no-store'}});
const problem=(error,status)=>json({ok:false,error},status);
const jobActions=new Set(['create','get','list','quote','sample','episode','redo','download','reference']);
const paidActions=new Set(['sample','episode','redo']);
const accountActions=new Set(['account','connect','connect-complete','disconnect']);
// Project creation contains both the original script and the editable shot descriptions.
export function productionBodyLimit(pathname){
  return ['/api/production/reference','/api/production/create'].includes(pathname)?6*1024*1024:512_000;
}
const callbackScript=`const q=new URLSearchParams(location.search);
history.replaceState(null,'',location.pathname);
const code=q.get('code'),state=q.get('state'),error=q.get('error');
if(window.opener && state && (code || error)){
 window.opener.postMessage({type:'dramago:kling-oauth',code,state,error},location.origin);
 document.getElementById('message').textContent='请返回 DramaGo 制作台查看连接结果。';
 window.close();
}`;
function callback(){
  const sha=createHash('sha256').update(callbackScript).digest('base64');
  return new Response('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>连接可灵 · DramaGo</title><p id="message">请返回发起授权的 DramaGo 制作台重新连接。</p><script>'+callbackScript+'</script></html>',{
    headers:{'content-type':'text/html;charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer',
      'content-security-policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'sha256-"+sha+"'"}});
}

export function createProductionRuntime({env={},authenticate,provider,jobService}){
  let adapter=provider, jobs=jobService, interval=null, ticking=false, closeAfterTick=false;
  const enabled=env.DRAMAGO_PRODUCTION_GENERATION==='approved';
  function accounts(){return adapter??=createKlingAccountAdapter({env});}
  const references=createReferenceStore({directory:env.DRAMAGO_PRODUCTION_DIR,ffmpeg:env.DRAMAGO_FFMPEG||'ffmpeg'});
  function storage(){
    if(jobs)return jobs;
    const directory=env.DRAMAGO_PRODUCTION_DIR;
    if(!directory||!path.isAbsolute(directory))throw Object.assign(new Error(),{code:'PRODUCTION_STORAGE_UNCONFIGURED',status:503});
    jobs=createProductionJobs({directory,provider:accounts(),quote:quoteProduction,references,ffmpeg:env.DRAMAGO_FFMPEG||'ffmpeg',
      ...(env.DRAMAGO_KLING_MEDIA_HOSTS?{mediaHosts:env.DRAMAGO_KLING_MEDIA_HOSTS.split(',').map(s=>s.trim()).filter(Boolean)}:{})});
    return jobs;
  }
  async function tick(){
    if(ticking)return;
    ticking=true;
    try{await storage().tick();}catch{/* Each project retains its last known status for the next pass. */}
    finally{ticking=false;if(closeAfterTick)jobs?.close?.();}
  }
  async function handle(request){
    const url=new URL(request.url);
    if(url.pathname==='/api/production/kling/callback')return request.method==='GET'?callback():problem('METHOD_NOT_ALLOWED',405);
    const action=url.pathname.slice('/api/production/'.length);
    if(!jobActions.has(action)&&!accountActions.has(action))return problem('ROUTE_NOT_FOUND',404);
    if(request.method!=='POST')return problem('METHOD_NOT_ALLOWED',405);
    try{
      const owner=await authenticate(request);
      if(owner instanceof Response)return owner;
      if(!/^[a-f0-9]{64}$/.test(owner||''))return problem('AUTH_REQUIRED',401);
      if(!/^application\/json(?:;|$)/i.test(request.headers.get('content-type')||''))return problem('CONTENT_TYPE_REQUIRED',415);
      const data=await request.text();
      if(Buffer.byteLength(data)>productionBodyLimit(url.pathname))return problem('REQUEST_TOO_LARGE',413);
      let body;try{body=JSON.parse(data);}catch{return problem('REQUEST_INVALID',400);}
      if(!body||typeof body!=='object'||Array.isArray(body))return problem('REQUEST_INVALID',400);
      if(action==='account'){
        const account=await accounts().account(owner);
        let models,modelOptions,referenceModels=[];
        if(account.connected){try{
          const result=await accounts().capabilities(owner);
          if(Array.isArray(result?.referenceModels))referenceModels=result.referenceModels.map(r=>typeof r==='string'?r:r.model).filter(Boolean);
          const rows=Array.isArray(result)?result:result?.models;
          if(Array.isArray(rows)){
            models=rows.map(row=>typeof row==='string'?row:row.id??row.model).filter(Boolean);
            modelOptions=rows.filter(row=>typeof row==='object').map(row=>({model:row.model??row.id,
              arguments:(row.arguments||[]).filter(a=>['duration','resolution','enable_audio','aspect_ratio'].includes(a.name))
                .map(a=>({name:a.name,allowedValues:a.allowedValues}))}));
          }
        }catch{/* Balance is still independently useful. */}}
        const canGenerate=enabled && account.generationEnabled!==false &&
          (account.mode!=='local_preview'||env.DRAMAGO_KLING_LOCAL_GENERATION==='approved');
        return json({connected:account.connected===true,balance:account.balance??null,checkedAt:account.checkedAt,
          mode:account.mode,canConnect:account.canConnect===true,referenceModels,...(models?{models,modelOptions}:{}),generationEnabled:canGenerate});
      }
      if(action==='connect'){
        const result=await accounts().begin(owner);
        return json({url:result.authorizationUrl??result.url??null,instructions:result.instructions});
      }
      if(action==='connect-complete')return json(await accounts().complete(owner,{state:body.state,code:body.code}));
      if(action==='disconnect')return json(await accounts().disconnect(owner));
      if(action==='reference')return json(await references.stage(owner,body));
      if(paidActions.has(action)&&!enabled)return problem('GENERATION_DISABLED',403);
      if(action==='download'){
        const file=await storage().download(owner,body.projectId,body.assetId);
        return new Response(Readable.toWeb(createReadStream(file.path)),{headers:{
          'content-type':file.contentType,'content-length':String(file.size),'cache-control':'no-store',
          'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(file.filename),'x-content-type-options':'nosniff'}});
      }
      return json(await storage().execute(owner,action,body));
    }catch(error){
      const code=/^[A-Z][A-Z_0-9]{1,75}$/.test(error?.code||'')?error.code:'PRODUCTION_UNAVAILABLE';
      const fallback={KLING_OAUTH_STATE_INVALID:400,KLING_REQUEST_INVALID:400,KLING_REFERENCE_INVALID:400,
        KLING_NOT_CONNECTED:409,KLING_AUTH_REQUIRED:409,KLING_ACCOUNT_CHANGED:409,KLING_AUTH_BUSY:409,KLING_LOCAL_READ_ONLY:403};
      const status=Number.isInteger(error?.status)&&error.status>=400&&error.status<600?error.status:(fallback[code]??503);
      return problem(code,status);
    }
  }
  return {handle,start(){
    closeAfterTick=false;
    if(interval||!enabled||(!env.DRAMAGO_PRODUCTION_DIR&&!jobService))return;
    interval=setInterval(tick,8000);interval.unref();void tick();
  },stop(){clearInterval(interval);interval=null;closeAfterTick=true;if(!ticking)jobs?.close?.();}};
}
