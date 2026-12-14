import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createWebFunctionHandler,WEB_REQUEST_TIMEOUT_MS} from './handler.mjs';
import {storyImagePaths} from './story-images.mjs';
import {productionBodyLimit} from './production-runtime.mjs';

export const PUBLIC_ASSETS=Object.freeze([
  'index.html','workbench.css','workbench.js',...storyImagePaths,'tencent-cloudbase-adapter.js','cloudbase.full.2.28.6.js',
  ...['store','domain','backup','service','pipeline','entry','production-pricing','production-ui','production-breakdown'].map(name=>`browser-local/${name}.js`),
  ...['core','content-mechanisms','provider-registry'].map(name=>`worker/${name}.js`)
]);
const json=(body,status=200)=>Response.json(body,{status,headers:{'cache-control':'no-store'}});
export function contentSecurityPolicy(html=''){
  const hashes=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/giu)]
    .filter(([tag])=>!/<script[^>]*\bsrc\s*=/iu.test(tag))
    .map(([,source])=>`'sha256-${createHash('sha256').update(source).digest('base64')}'`);
  // The pinned CloudBase SDK uses a small WebAssembly arithmetic helper.
  // Permit Wasm compilation, while JavaScript string evaluation stays blocked.
  return ["default-src 'none'",`script-src 'self' 'wasm-unsafe-eval' ${hashes.join(' ')}`,"style-src 'self' 'unsafe-inline'",
    "connect-src 'self' https://dramago-v14-preview-d5bhad4950a4.ap-shanghai.tcb-api.tencentcloudapi.com https://dramago-v14-preview-d5bhad4950a4.api.tcloudbasegateway.com",
    "img-src 'self' data: blob:","media-src blob:","font-src 'self'","base-uri 'none'","object-src 'none'","frame-ancestors 'none'","form-action 'self'"].join('; ');
}

async function boundedBody(request,limit){
  const declared=Number(request.headers['content-length']||0);
  if(declared>limit)throw Object.assign(new Error('REQUEST_TOO_LARGE'),{status:413});
  const parts=[];let bytes=0;
  for await(const part of request){bytes+=part.length;if(bytes>limit)throw Object.assign(new Error('REQUEST_TOO_LARGE'),{status:413});parts.push(part);}
  return Buffer.concat(parts);
}

export function createWebFunctionServer({env={},handler=null,publicDirectory=path.join(import.meta.dirname,'public')}={}){
  const publicOrigin=String(env.DRAMAGO_PUBLIC_ORIGIN||'');
  if(!publicOrigin)throw new Error('PUBLIC_ORIGIN_REQUIRED');
  // Validate even when tests supply a controlled handler.
  const runtime=createWebFunctionHandler({env});
  const app=handler||runtime;
  const server=createServer(async(request,response)=>{
    let result;
    try{
      const url=new URL(request.url,publicOrigin);
      if(url.origin!==publicOrigin)result=json({ok:false,error:'ORIGIN_REJECTED'},403);
      else if(url.pathname==='/api/production/kling/callback' && request.method==='GET'){
        result=await app.handle(new Request(url));
      }else if(url.pathname.startsWith('/api/')){
        if(request.method!=='POST')result=json({ok:false,error:'METHOD_NOT_ALLOWED'},405);
        else{
          const body=await boundedBody(request,productionBodyLimit(url.pathname)),headers=new Headers();
          for(const [name,value]of Object.entries(request.headers))if(value!==undefined){
            headers.set(name,Array.isArray(value)?value.join(','):value);
          }
          result=await app.handle(new Request(url,{method:'POST',headers,body}));
        }
      }else if(request.method==='GET'||request.method==='HEAD'){
        const asset=url.pathname==='/'?'index.html':url.pathname.slice(1);
        if(!PUBLIC_ASSETS.includes(asset))result=json({ok:false,error:'NOT_FOUND'},404);
        else{
          const bytes=await readFile(path.join(publicDirectory,...asset.split('/')));
          const type = asset.endsWith('.webp') ? 'image/webp' : asset.endsWith('.html') ? 'text/html;charset=utf-8'
            : asset.endsWith('.css') ? 'text/css;charset=utf-8' : 'text/javascript;charset=utf-8';
          result=new Response(bytes,{headers:{'content-type':type,'cache-control':'no-store'}});
          if(asset.endsWith('.html'))result.headers.set('Content-Security-Policy',contentSecurityPolicy(bytes.toString('utf8')));
        }
      }else result=json({ok:false,error:'METHOD_NOT_ALLOWED'},405);
    }catch(error){
      // Never return exceptions, submitted content, credentials or raw headers.
      result=error?.status===413?json({ok:false,error:'REQUEST_TOO_LARGE'},413)
        :error?.code==='ENOENT'?json({ok:false,error:'NOT_FOUND'},404)
        :json({ok:false,error:'WEB_RUNTIME_REQUEST_FAILED'},502);
    }
    if(response.destroyed)return;
    response.statusCode=result.status;
    result.headers.forEach((value,name)=>response.setHeader(name,value));
    response.setHeader('X-Content-Type-Options','nosniff');response.setHeader('X-Frame-Options','DENY');
    response.setHeader('Referrer-Policy','no-referrer');
    response.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
    response.setHeader('Strict-Transport-Security','max-age=15552000');
    if(request.method==='HEAD'||!result.body){response.end();return;}
    await pipeline(Readable.fromWeb(result.body),response).catch(()=>response.destroy());
  });
  server.requestTimeout=WEB_REQUEST_TIMEOUT_MS;
  server.headersTimeout=15_000;
  // Node requestTimeout bounds receiving the request, not response execution.
  // Bound idle sockets separately while the provider is working.
  server.setTimeout(WEB_REQUEST_TIMEOUT_MS,socket=>socket.destroy());
  server.once('listening',()=>app.start?.());
  server.once('close',()=>app.stop?.());
  return server;
}

if(process.argv[1]&&pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const env=process.env;
  // A published service needs a deliberate host setting and verified TLS proxy.
  // Local startup binds only to loopback by default.
  const server=createWebFunctionServer({env});
  const port=Number(env.PORT||9000),host=env.DRAMAGO_BIND_HOST||'127.0.0.1';
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('INVALID_LISTEN_PORT');
  server.listen(port,host,()=>console.log('DramaGo Web runtime started. No request content logging is enabled.'));
}
