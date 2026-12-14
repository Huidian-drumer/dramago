// Prepare an inactive HTTPS entry and test it on loopback. No public listener,
// certificate request, existing Caddy change, identity or provider call is made.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtemp,readFile,writeFile,mkdir,lstat,rm,realpath} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {renderHttpsEntry,renderHttpsService} from './https-entry-config.mjs';
import {startPrivateCaddyTransport as baseTransport} from './caddy-private-transport.mjs';

export const startPrivateCaddyTransport=origin=>baseTransport(origin,{
  configurationFactory:settings=>renderHttpsEntry({privateTest:settings})
});

async function prepare(){
  assert.equal(process.platform,'linux','LINUX_HOST_REQUIRED');
  assert.equal(process.getuid(),0,'ROOT_PREPARATION_REQUIRED');
  const temporary=await mkdtemp(path.join(os.tmpdir(),'dramago-https-prepare-'));
  const env={PATH:process.env.PATH||'',XDG_CONFIG_HOME:temporary,XDG_DATA_HOME:temporary};
  const run=(program,args)=>execFileSync(program,args,{env,encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']});
  const digest=content=>createHash('sha256').update(content).digest('hex');
  let transport;
  try{
    const candidate=renderHttpsEntry();
    const candidatePath=path.join(temporary,'Caddyfile');
    await writeFile(candidatePath,candidate,{mode:0o600});
    const adapted=JSON.parse(run('caddy',['adapt','--config',candidatePath,'--adapter','caddyfile']));
    assert.equal(adapted.admin.disabled,true);
    const servers=Object.values(adapted.apps.http.servers);
    assert.ok(servers.length>0);
    for(const server of servers){
      assert.deepEqual(server.listen,['0.0.0.0:443']);
      assert.equal(server.automatic_https.disable_redirects,true);
    }
    const policies=adapted.apps.tls.automation.policies;
    assert.ok(policies.length>0);
    for(const policy of policies)for(const issuer of policy.issuers){
      assert.equal(issuer.module,'acme');
      assert.equal(issuer.challenges.http.disabled,true);
    }
    run('caddy',['validate','--config',candidatePath,'--adapter','caddyfile']);
    assert.equal(run('systemctl',['is-active','dramago-preview.service']).trim(),'active');
    assert.equal(run('ss',['-H','-lnt','sport = :443']).trim(),'','PUBLIC_443_ALREADY_OCCUPIED');

    transport=await startPrivateCaddyTransport('http://127.0.0.1:9000');
    const home=await transport.fetch('/',{method:'GET'});
    assert.equal(home.status,200);
    assert.match(await home.text(),/transportProfile:'web_function'/u);
    for(const route of ['/.env','/server.mjs','/backend/gate-d-auth-bridge-core.js']){
      assert.equal((await transport.fetch(route,{method:'GET'})).status,404);
    }
    assert.equal((await transport.fetch('/api/session',{method:'GET'})).status,405);
    assert.equal((await transport.fetch('/api/session',{method:'POST',headers:{origin:'https://dramago.cc','sec-fetch-site':'same-origin','content-type':'application/json'},body:'{}'})).status,401);
    const redirect=await transport.fetch('/?from=www',{host:'www.dramago.cc',method:'GET'});
    assert.equal(redirect.status,308);
    assert.equal(redirect.headers.get('location'),'https://dramago.cc/?from=www');
    assert.equal((await transport.fetch('/',{host:'www.dramago.cc',servername:'dramago.cc',method:'GET'})).status,421);
    await transport.close();transport=null;

    const configHash=digest(candidate);
    const preparedDirectory=`/opt/dramago/prepared/https-${configHash.slice(0,12)}`;
    const caddyPath=run('/bin/sh',['-c','command -v caddy']).trim();
    const unit=renderHttpsService({caddyPath,preparedDirectory});
    const rollback='#!/bin/sh\nset -eu\nsystemctl disable --now dramago-https.service\nprintf "DRAMAGO_HTTPS_STOPPED=true\\n"\n';
    const files={'Caddyfile':candidate,'dramago-https.service':unit,'rollback.sh':rollback};
    const manifest={schema:'dramago-prepared-https-v1',created_at:new Date().toISOString(),
      files:Object.fromEntries(Object.entries(files).map(([name,content])=>[name,{sha256:digest(content)}])),
      activated:false,requires_release_review:true,public_listener:'0.0.0.0:443',upstream:'127.0.0.1:9000',
      certificate_issuance:'ACME TLS-ALPN on future activation; no HTTP-80 dependency'};
    await mkdir('/opt/dramago/prepared',{recursive:true,mode:0o755});
    const parent=await realpath('/opt/dramago/prepared');
    assert.equal(parent,'/opt/dramago/prepared','PREPARED_DIRECTORY_SYMLINK');
    let created=false;
    try{await mkdir(preparedDirectory,{mode:0o755});created=true;}catch(error){if(error.code!=='EEXIST')throw error;}
    const stat=await lstat(preparedDirectory);assert.ok(stat.isDirectory()&&!stat.isSymbolicLink());
    if(created){
      for(const [name,content]of Object.entries(files))await writeFile(path.join(preparedDirectory,name),content,{flag:'wx',mode:name.endsWith('.sh')?0o755:0o644});
      await writeFile(path.join(preparedDirectory,'manifest.json'),JSON.stringify(manifest,null,2)+'\n',{flag:'wx',mode:0o644});
    }else{
      for(const [name,content]of Object.entries(files))assert.equal(await readFile(path.join(preparedDirectory,name),'utf8'),content,'PREPARED_FILE_CHANGED');
    }
    run('systemd-analyze',['verify',path.join(preparedDirectory,'dramago-https.service')]);
    console.log(JSON.stringify({schema:'dramago-https-preparation-result-v1',pass:true,prepared_directory:preparedDirectory,
      configuration_sha256:configHash,files:manifest.files,stage_created:created,public_config_validated:true,
      ipv4_only_public_candidate:true,private_https_routing_pass:true,root_status:200,www_redirect_status:308,sni_mismatch_status:421,
      anonymous_status:401,backend_files_status:404,tls_certificate_verified:true,
      systemd_unit_validated:true,existing_caddy_changed:false,service_installed:false,service_started:false,
      public_certificate_requested:false,public_ports_changed:false,real_cloud_auth:false,real_provider_calls:0}));
  }finally{
    await transport?.close();
    const resolved=await realpath(temporary);
    assert.ok(resolved.startsWith(path.join(os.tmpdir(),'dramago-https-prepare-')));
    await rm(resolved,{recursive:true,force:true});
  }
}
if(process.argv.includes('--prepare'))await prepare();
