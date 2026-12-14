import {mkdir,writeFile} from 'node:fs/promises';

const origin=process.env.DRAMAGO_BROWSER_ORIGIN||'http://127.0.0.1:8791';
const output='reports/saas-kinde-edge-gate/edge-local-api.json';
const brief={operation:'CREATE',source_version_id:null,target_scope:{type:'full'},user_instruction:'受控合成验收',output_preferences:{target_length:100}};
const results=[];
const check=(name,pass,details={})=>{results.push({name,pass,...details});if(!pass)process.exitCode=1;};
const send=(path,{body,cookie,csrf,originHeader=origin}={})=>fetch(origin+path,{method:body?'POST':'GET',redirect:'manual',headers:{...(body?{'content-type':'application/json',origin:originHeader}:{}),...(cookie?{cookie}:{}),...(csrf?{'x-csrf-token':csrf}:{})},body:body?JSON.stringify(body):undefined});

let response=await send('/proxy/ai',{body:{}});check('anonymous AI rejected',response.status===401,{http:response.status});
response=await send('/auth/test-login',{body:{controlled_consent:true}});const cookie=response.headers.get('set-cookie')?.split(';')[0],session=await response.json();check('controlled local login',response.status===200&&session.real_email_verified===false&&Boolean(session.csrf_token),{http:response.status});
response=await send('/proxy/authorize',{cookie,csrf:session.csrf_token,body:{stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],confirm_cost:true,confirm_disclosure:true}});const authorization=await response.json();check('server authorization created',response.status===200&&authorization.max_calls===1,{http:response.status});
const callBody={role:'writer',provider:'deepseek',model:'deepseek-v4-pro',request_id:'edge_concurrent_same_id',authorization_id:authorization.authorization_id,brief,confirm_cost:true,confirm_disclosure:true,controlled:true};
const pair=await Promise.all([send('/proxy/ai',{cookie,csrf:session.csrf_token,body:callBody}),send('/proxy/ai',{cookie,csrf:session.csrf_token,body:callBody})]);check('D1 duplicate request exclusion',[...pair.map(x=>x.status)].sort().join(',')==='200,409',{http:pair.map(x=>x.status)});
response=await send('/proxy/authorize',{cookie,csrf:session.csrf_token,originHeader:'https://evil.example',body:{stages:['writer'],models:[{role:'writer',provider:'deepseek',model:'deepseek-v4-pro'}],confirm_cost:true,confirm_disclosure:true}});check('cross-site authorization rejected',response.status===403,{http:response.status});
response=await send('/auth/session',{cookie});const rotated=await response.json();response=await send('/auth/logout',{cookie,csrf:rotated.csrf_token,body:{}});check('logout succeeds with rotated CSRF',response.status===200,{http:response.status});
response=await send('/auth/session',{cookie});check('revoked session cannot resume',(await response.json()).authenticated===false,{http:response.status});
await mkdir('reports/saas-kinde-edge-gate',{recursive:true});await writeFile(output,JSON.stringify({origin,controlled_provider:true,real_kinde:false,real_provider:false,results,pass:results.every(x=>x.pass)},null,2));
console.log(JSON.stringify({output,pass:results.every(x=>x.pass),results},null,2));
