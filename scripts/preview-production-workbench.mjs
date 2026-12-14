// Offline by default. --desktop-owner explicitly links this OS user's account
// to a loopback-only preview, using a browser session separate from the public site.
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {randomBytes,createHash,timingSafeEqual} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {spawn} from 'node:child_process';
import {PUBLIC_ASSETS} from '../experiments/tencent-web-function/server.mjs';
import {createProductionRuntime,productionBodyLimit} from '../experiments/tencent-web-function/production-runtime.mjs';

const root=path.resolve(import.meta.dirname,'../dist/browser-local');
const allowed=new Set(PUBLIC_ASSETS.filter(file=>!file.startsWith('cloudbase.')&&!file.startsWith('tencent-cloudbase-'))
  .map(file=>/^(browser-local|worker)\//u.test(file)?file.replace(/\.js$/u,'.mjs'):file));
const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.webp':'image/webp'};
const port=Number(process.argv.slice(2).find(s=>/^\d+$/.test(s))||8794);
const origin='http://127.0.0.1:'+port;
const desktop=process.argv.includes('--desktop-owner');
const entrySecret=randomBytes(24).toString('hex'),cookie=randomBytes(32).toString('hex');
let entryExpires=Date.now()+60*60*1000;
const owner=createHash('sha256').update('dramago-desktop:'+os.homedir()).digest('hex');
const cliBase=process.env.LOCALAPPDATA||path.join(os.homedir(),'.local','share');
const runtime=createProductionRuntime({env:desktop?{
  ...process.env,DRAMAGO_PUBLIC_ORIGIN:origin,DRAMAGO_KLING_MODE:'local_preview',DRAMAGO_KLING_LOCAL_OWNER:owner,
  DRAMAGO_KLING_LOCAL_HOME:process.env.KLING_HOME||path.join(os.homedir(),'.kling'),
  DRAMAGO_KLING_CLI_PATH:process.env.DRAMAGO_KLING_CLI_PATH||path.join(cliBase,'DramaGo','tools','kling-cn','node_modules','@klingai','cli-cn','dist','cli.js'),
  DRAMAGO_PRODUCTION_DIR:process.env.DRAMAGO_PRODUCTION_DIR||path.join(cliBase,'DramaGo','production','desktop-projects')
}:{},authenticate:async request=>{
  const incoming=(request.headers.get('cookie')||'').split(';').map(v=>v.trim());
  if(!desktop||request.headers.get('origin')!==origin||request.headers.get('x-dramago-desktop')!=='1'||
     request.headers.get('sec-fetch-site')!=='same-origin'||!incoming.includes('dg_desktop_session='+cookie)){
    return Response.json({ok:false,error:'DESKTOP_SESSION_REQUIRED'},{status:401,headers:{'cache-control':'no-store'}});
  }
  return owner;
}});
await readFile(path.join(root,'workbench.js')); // Build with node scripts/build-browser-local.mjs first.
const server=createServer(async(req,res)=>{
  let pathname;
  try{pathname=new URL(req.url,'http://127.0.0.1').pathname;}catch{res.writeHead(400).end();return;}
  if(req.headers.host!=='127.0.0.1:'+port){res.writeHead(404).end();return;}
  if(desktop && pathname.startsWith('/desktop/') && req.method==='GET'){
    const supplied=Buffer.from(pathname.slice(9)),expected=Buffer.from(entrySecret);
    if(supplied.length!==expected.length||!timingSafeEqual(expected,supplied)||Date.now()>entryExpires){res.writeHead(404).end();return;}
    res.writeHead(303,{'location':'/','cache-control':'no-store','referrer-policy':'no-referrer',
      'set-cookie':'dg_desktop_session='+cookie+'; HttpOnly; SameSite=Strict; Path=/api/production'}).end();return;
  }
  if(pathname.startsWith('/api/production/') && req.method==='POST'){
    try{
      const parts=[];let size=0;
      const limit=productionBodyLimit(pathname);
      for await(const part of req){size+=part.length;if(size>limit){res.writeHead(413).end();return;}parts.push(part);}
      const result=await runtime.handle(new Request(origin+pathname,{method:'POST',headers:req.headers,body:Buffer.concat(parts)}));
      res.writeHead(result.status,Object.fromEntries(result.headers));
      if(result.body)await pipeline(Readable.fromWeb(result.body),res);else res.end();
    }catch{if(!res.headersSent)res.writeHead(503);res.end();}
    return;
  }
  const file=pathname==='/'?'index.html':pathname.slice(1);
  if(req.headers.host!=='127.0.0.1:'+port || !['GET','HEAD'].includes(req.method) || !allowed.has(file)){
    res.writeHead(404).end();return;
  }
  try{
    const body=await readFile(path.join(root,file));
    res.writeHead(200,{'content-type':mime[path.extname(file)],'cache-control':'no-store','x-content-type-options':'nosniff',
      'content-security-policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}).end(req.method==='HEAD'?undefined:body);
  }catch{res.writeHead(404).end();}
});
server.once('close',runtime.stop);
server.once('error',error=>{
  console.error(error.code==='EADDRINUSE'?'端口已占用，请先关闭原来的 DramaGo 窗口。':'制作台启动失败，请检查本机网络设置。');
  process.exitCode=1;
});
server.listen(port,'127.0.0.1',()=>{
  runtime.start();
  const address=origin+(desktop?'/desktop/'+entrySecret:'/');
  console.log('DramaGo 本机制作台 '+address);
  if(process.platform==='win32'&&process.argv.includes('--open')){
    const browser=spawn('rundll32.exe',['url.dll,FileProtocolHandler',address],{stdio:'ignore',windowsHide:true});
    browser.once('error',()=>console.log('请将上方地址粘贴到本机浏览器。'));
    browser.unref();
  }
});
