// Isolated TLS transport for host QA. Never reloads the existing Caddy service,
// uses public ports, obtains a public certificate, or installs a trust root.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdtemp,readFile,writeFile,chmod,realpath,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {request} from 'node:https';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';

export async function startPrivateCaddyTransport(upstreamOrigin,{configurationFactory=null,existingCertificateFiles=null}={}){
  const upstream=new URL(upstreamOrigin);
  assert.equal(upstream.protocol,'http:');assert.equal(upstream.hostname,'127.0.0.1');
  assert.ok(upstream.port);assert.equal(upstream.pathname,'/');
  const directory=await mkdtemp(path.join(os.tmpdir(),'dramago-caddy-private-'));
  await chmod(directory,0o700);
  // Child programs do not inherit provider credentials or the user's config.
  const env={PATH:process.env.PATH||'',HOME:directory,XDG_CONFIG_HOME:directory,XDG_DATA_HOME:directory};
  const cert=existingCertificateFiles?.cert||path.join(directory,'test.crt');
  const key=existingCertificateFiles?.key||path.join(directory,'test.key');
  const config=path.join(directory,'Caddyfile');
  let child;
  async function close(){
    if(child?.pid&&child.exitCode===null&&child.signalCode===null){
      await new Promise(resolve=>{
        const timer=setTimeout(()=>{child.kill('SIGKILL');},5000);timer.unref();
        child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');
      });
    }
    const resolved=await realpath(directory);
    assert.equal(resolved,path.resolve(directory),'QA_DIRECTORY_CHANGED');
    assert.ok(resolved.startsWith(path.join(os.tmpdir(),'dramago-caddy-private-')),'UNSAFE_QA_CLEANUP');
    await rm(resolved,{recursive:true,force:true});
  }
  try{
    const version=execFileSync('caddy',['version'],{env,encoding:'utf8',timeout:10000,stdio:['ignore','pipe','pipe']}).match(/v\d+\.\d+\.\d+/)?.[0];
    assert.ok(version,'CADDY_VERSION_UNAVAILABLE');
    if(existingCertificateFiles){
      assert.ok(path.isAbsolute(cert)&&path.isAbsolute(key),'ABSOLUTE_CERTIFICATE_PATHS_REQUIRED');
    }else{
      execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,
        '-days','1','-subj','/CN=dramago.cc','-addext','subjectAltName=DNS:dramago.cc,DNS:www.dramago.cc'],
        {env,timeout:15000,stdio:['ignore','ignore','pipe']});
      await chmod(key,0o600);
    }
    const reservation=createServer();
    await new Promise((resolve,reject)=>{reservation.once('error',reject);reservation.listen(0,'127.0.0.1',resolve);});
    const port=reservation.address().port;
    await new Promise(resolve=>reservation.close(resolve));
    const base=`{
  admin off
  persist_config off
  auto_https off
  log {
    output discard
  }
  servers {
    protocols h1
    timeouts {
      read_header 15s
      read_body 330s
      write 360s
      idle 360s
      read_body_idle 330s
      write_idle 360s
    }
  }
}
https://dramago.cc:${port} {
  bind 127.0.0.1
  tls ${JSON.stringify(cert)} ${JSON.stringify(key)}
  reverse_proxy 127.0.0.1:${upstream.port} {
    header_up Host dramago.cc
    header_up X-Forwarded-Host dramago.cc
    header_up X-Forwarded-Proto https
    header_up -Forwarded
    lb_try_duration 0s
    transport http {
      dial_timeout 5s
      response_header_timeout 360s
      read_timeout 360s
      write_timeout 330s
    }
  }
}
`;
    let configuration=configurationFactory?configurationFactory({port,cert,key,upstreamPort:Number(upstream.port)}):base,legacyTimeoutFields=false;
    // Older Caddy releases predate the separate idle-body/write fields.
    // Remove only those explicitly reported as unsupported; retain all other
    // deadlines and prove the effective behavior with the 175-second test.
    for(let attempt=0;attempt<3;attempt++){
      await writeFile(config,configuration,{mode:0o600});
      try{
        execFileSync('caddy',['validate','--config',config,'--adapter','caddyfile'],
          {env,timeout:10000,stdio:['ignore','pipe','pipe']});
        break;
      }catch(error){
        const diagnostic=String(error.stderr||'');
        const unsupported=['read_body_idle','write_idle'].find(name=>
          configuration.includes(name)&&new RegExp('unrecognized (?:option|subdirective)[^\\n]*'+name).test(diagnostic));
        if(!unsupported||attempt===2)throw new Error('PRIVATE_CADDY_CONFIG_INVALID');
        configuration=configuration.split('\n').filter(line=>!line.trim().startsWith(unsupported+' ')).join('\n');
        legacyTimeoutFields=true;
      }
    }
    // Issued public certificates use Node's normal CA store. Only the isolated,
    // generated test certificate gets an explicit test trust anchor.
    const trust=existingCertificateFiles?{}:{ca:await readFile(cert)};
    child=spawn('caddy',['run','--config',config,'--adapter','caddyfile'],{env,stdio:'ignore'});
    let startupError=false;child.on('error',()=>{startupError=true;});
    const fetchThroughTls=(route,options={})=>new Promise((resolve,reject)=>{
      assert.ok(route.startsWith('/')&&!route.startsWith('//'),'LOCAL_ROUTE_REQUIRED');
      const host=options.host||'dramago.cc',servername=options.servername||host;
      assert.ok(['dramago.cc','www.dramago.cc'].includes(host),'QA_HOST_REQUIRED');
      assert.ok(['dramago.cc','www.dramago.cc'].includes(servername),'QA_SNI_REQUIRED');
      const call=request({hostname:'127.0.0.1',port,path:route,servername,...trust,rejectUnauthorized:true,
        method:options.method||'POST',headers:{...(options.headers||{}),host},
        signal:AbortSignal.timeout(options.timeoutMs||330000)},response=>{
        const parts=[];let bytes=0;
        response.on('data',part=>{bytes+=part.length;if(bytes>1000000)response.destroy(new Error('QA_RESPONSE_TOO_LARGE'));else parts.push(part);});
        response.on('error',reject);
        response.on('end',()=>resolve(new Response(Buffer.concat(parts),{status:response.statusCode,
          headers:Object.fromEntries(Object.entries(response.headers).filter(([,value])=>value!==undefined)
            .map(([name,value])=>[name,Array.isArray(value)?value.join(', '):value]))})));
      });
      call.on('error',reject);call.end(options.body);
    });
    let ready=false;
    for(let attempt=0;attempt<30;attempt++){
      if(startupError||child.exitCode!==null)throw new Error('PRIVATE_CADDY_START_FAILED');
      try{const result=await fetchThroughTls('/',{method:'GET',timeoutMs:1000});if(result.status===200){ready=true;break;}}catch{}
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.ok(ready,'PRIVATE_CADDY_NOT_READY');
    return{fetch:fetchThroughTls,close,version,legacyTimeoutFields,
      configurationSha256:createHash('sha256').update(configuration).digest('hex')};
  }catch(error){await close();throw error;}
}
