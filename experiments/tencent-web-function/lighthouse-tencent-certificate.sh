#!/bin/bash
set -euo pipefail
cert_work=$(mktemp -d /tmp/dramago-cert-bundle.XXXXXX)
case "$cert_work" in /tmp/dramago-cert-bundle.*) ;; *) exit 1;; esac
cleanup() {
  rm -f -- "$cert_work/https-entry-config.mjs"
  rm -f -- "$cert_work/caddy-private-transport.mjs"
  rm -f -- "$cert_work/lighthouse-tencent-certificate.mjs"
  rmdir -- "$cert_work"
}
trap cleanup EXIT
umask 077
cat > "$cert_work/https-entry-config.mjs" <<'DRAMAGO_CERT_FILE_0'
// The public configuration is a prepared candidate. Rendering never starts Caddy.
const quote=value=>{
  if(typeof value!=='string'||!value.startsWith('/')||/[\r\n\0]/u.test(value))throw new Error('INVALID_LOCAL_PATH');
  return JSON.stringify(value);
};
const portNumber=value=>{
  if(!Number.isInteger(value)||value<1||value>65535)throw new Error('INVALID_LOCAL_PORT');
  return value;
};
export function renderHttpsEntry({privateTest=null,certificateFiles=null}={}){
  if(privateTest&&certificateFiles)throw new Error('AMBIGUOUS_TLS_CERTIFICATE_SOURCE');
  const bind=privateTest?'127.0.0.1':'0.0.0.0';
  const port=privateTest?portNumber(privateTest.port):443;
  const upstream=privateTest?portNumber(privateTest.upstreamPort):9000;
  const suffix=port===443?'':`:${port}`;
  const localCertificate=privateTest||certificateFiles;
  const credentialPath=(value,name)=>value===`{$CREDENTIALS_DIRECTORY}/${name}`?JSON.stringify(value):quote(value);
  const tls=localCertificate?`tls ${credentialPath(localCertificate.cert,'tls-cert')} ${credentialPath(localCertificate.key,'tls-key')}`:
    'tls {\n    issuer acme {\n      disable_http_challenge\n    }\n  }';
  return `{
  admin off
  persist_config off
  auto_https ${localCertificate?'off':'disable_redirects'}
  grace_period 360s
  log {
    output discard
  }
  servers {
    protocols h1 h2
    strict_sni_host on
    timeouts {
      read_header 15s
      read_body 330s
      read_body_idle 330s
      write 360s
      write_idle 360s
      idle 360s
    }
  }
}
https://dramago.cc${suffix} {
  bind ${bind}
  ${tls}
  reverse_proxy 127.0.0.1:${upstream} {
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
https://www.dramago.cc${suffix} {
  bind ${bind}
  ${tls}
  redir https://dramago.cc{uri} 308
}
`;
}

export function renderHttpsService({caddyPath,preparedDirectory,certificatePath=null,certificateKeyPath=null}){
  if(Boolean(certificatePath)!==Boolean(certificateKeyPath))throw new Error('INCOMPLETE_CERTIFICATE_PATHS');
  for(const value of [caddyPath,preparedDirectory,...(certificateKeyPath?[certificatePath,certificateKeyPath]:[])]){
    if(typeof value!=='string'||!/^\/[a-zA-Z0-9_./-]+$/u.test(value)||value.split('/').includes('..'))throw new Error('INVALID_SERVICE_PATH');
  }
  return `[Unit]
Description=DramaGo HTTPS entry
Wants=network-online.target
After=network-online.target dramago-preview.service
Requires=dramago-preview.service
ConditionPathExists=/etc/dramago/https-release-approved
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=simple
DynamicUser=true
StateDirectory=dramago-https
WorkingDirectory=${preparedDirectory}
ExecStartPre=${caddyPath} validate --config ${preparedDirectory}/Caddyfile --adapter caddyfile
ExecStart=${caddyPath} run --config ${preparedDirectory}/Caddyfile --adapter caddyfile
${certificateKeyPath?`LoadCredential=tls-cert:${certificatePath}\nLoadCredential=tls-key:${certificateKeyPath}\n`:''}Environment=XDG_DATA_HOME=/var/lib/dramago-https
Environment=XDG_CONFIG_HOME=/var/lib/dramago-https
NoNewPrivileges=true
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
UMask=0077
MemoryMax=256M
TasksMax=64
StandardOutput=null
StandardError=null
Restart=on-failure
RestartSec=5
TimeoutStopSec=370

[Install]
WantedBy=multi-user.target
`;
}

DRAMAGO_CERT_FILE_0
cat > "$cert_work/caddy-private-transport.mjs" <<'DRAMAGO_CERT_FILE_1'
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

DRAMAGO_CERT_FILE_1
cat > "$cert_work/lighthouse-tencent-certificate.mjs" <<'DRAMAGO_CERT_FILE_2'
// Installs the uploaded certificate as protected systemd credentials, validates
// it on loopback, and leaves the public entry inactive pending launch review.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,X509Certificate,createPrivateKey} from 'node:crypto';
import {readFile,writeFile,mkdir,lstat,realpath,chmod,mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {renderHttpsEntry,renderHttpsService} from './https-entry-config.mjs';
import {startPrivateCaddyTransport} from './caddy-private-transport.mjs';

const certificateId='c6fbtEPL';
const archive='/root/dramago-tls-c6fbtEPL-nginx.zip';
const archiveSha256='88e89ff035f3a02f91bb971850536df5e39d6c3c39e4e51273b8eeb38ac4534d';
const certificateDirectory=`/etc/dramago/tls/${certificateId}`;
const certificateFiles={cert:`${certificateDirectory}/tls-cert`,key:`${certificateDirectory}/tls-key`};
let phase='initial_checks';
let safeDiagnostic=null;
const digest=value=>createHash('sha256').update(value).digest('hex');
const unzip=`import os,sys,zipfile
archive,directory=sys.argv[1:]
expected={'dramago.cc_nginx/dramago.cc_bundle.pem':'tls-cert','dramago.cc_nginx/dramago.cc.key':'tls-key'}
with zipfile.ZipFile(archive) as z:
    assert len(z.infolist())==5
    for source,target in expected.items():
        matches=[i for i in z.infolist() if i.filename==source]
        assert len(matches)==1
        i=matches[0]
        assert 0<i.file_size<20000 and not (i.flag_bits&1)
        data=z.read(i)
        p=os.path.join(directory,target)
        if os.path.lexists(p):
            assert not os.path.islink(p)
            with open(p,'rb') as f: assert f.read()==data
        else:
            fd=os.open(p,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
            with os.fdopen(fd,'wb') as f: f.write(data)
        os.chmod(p,0o600)
`;

async function exists(file){try{await lstat(file);return true;}catch(error){if(error.code==='ENOENT')return false;throw error;}}
async function safeDirectory(directory,mode){
  try{await mkdir(directory,{mode});}catch(error){if(error.code!=='EEXIST')throw error;}
  const stat=await lstat(directory);
  assert.ok(stat.isDirectory()&&!stat.isSymbolicLink()&&stat.uid===0,'UNSAFE_INSTALL_DIRECTORY');
  assert.equal(await realpath(directory),directory,'INSTALL_DIRECTORY_SYMLINK');
  assert.equal(stat.mode&0o022,0,'WRITABLE_INSTALL_DIRECTORY');
  // The TAT wrapper deliberately uses umask 077. Public configuration paths
  // need explicit traversal permissions for DynamicUser after creation.
  await chmod(directory,mode);
}
async function putFile(file,content,mode){
  if(await exists(file)){
    const stat=await lstat(file);
    assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.uid===0,'UNSAFE_INSTALL_FILE');
    assert.equal(await readFile(file,'utf8'),content,'EXISTING_FILE_DIFFERS');
  }else await writeFile(file,content,{mode,flag:'wx'});
  await chmod(file,mode);
}

export async function installTencentCertificate(){
  assert.equal(process.platform,'linux','LINUX_HOST_REQUIRED');
  assert.equal(process.getuid(),0,'ROOT_REQUIRED');
  const temporary=await mkdtemp(path.join(os.tmpdir(),'dramago-cert-prepare-'));
  await chmod(temporary,0o700);
  const env={PATH:process.env.PATH||'',HOME:temporary,XDG_CONFIG_HOME:temporary,XDG_DATA_HOME:temporary};
  const run=(program,args,additionalEnv={})=>execFileSync(program,args,{env:{...env,...additionalEnv},encoding:'utf8',timeout:20000,stdio:['ignore','pipe','pipe']});
  const serviceActive=name=>{try{return run('systemctl',['is-active',name]).trim();}catch{return 'inactive';}};
  const serviceEnabled=()=>{try{return run('systemctl',['is-enabled','dramago-https.service']).trim();}catch{return 'disabled';}};
  let transport;
  try{
    assert.equal(await exists('/etc/dramago/https-release-approved'),false,'RELEASE_MARKER_ALREADY_PRESENT');
    assert.equal(run('systemctl',['is-active','dramago-preview.service']).trim(),'active');
    assert.equal(serviceActive('dramago-https.service'),'inactive','HTTPS_SERVICE_ALREADY_ACTIVE');
    assert.notEqual(serviceEnabled(),'enabled','HTTPS_SERVICE_ALREADY_ENABLED');
    assert.equal(run('ss',['-H','-lnt','sport = :443']).trim(),'','PUBLIC_443_OCCUPIED');
    const originalCaddyState=serviceActive('caddy.service');
    phase='archive_verification';
    const archiveStat=await lstat(archive);
    assert.ok(archiveStat.isFile()&&!archiveStat.isSymbolicLink()&&archiveStat.uid===0,'UNSAFE_CERTIFICATE_ARCHIVE');
    assert.equal(archiveStat.size,12330,'ARCHIVE_SIZE_MISMATCH');
    assert.equal(digest(await readFile(archive)),archiveSha256,'ARCHIVE_HASH_MISMATCH');
    await chmod(archive,0o600);
    phase='protected_certificate_install';
    await safeDirectory('/etc/dramago',0o755);
    await safeDirectory('/etc/dramago/tls',0o700);
    await safeDirectory(certificateDirectory,0o700);
    await chmod('/etc/dramago/tls',0o700);
    await chmod(certificateDirectory,0o700);
    run('python3',['-c',unzip,archive,certificateDirectory]);
    for(const file of Object.values(certificateFiles)){
      const stat=await lstat(file);
      assert.ok(stat.isFile()&&!stat.isSymbolicLink()&&stat.uid===0,'UNSAFE_CERTIFICATE_FILE');
      assert.equal(stat.mode&0o777,0o600,'CERTIFICATE_FILE_PERMISSIONS');
    }
    phase='certificate_identity_and_key_match';
    const certificate=new X509Certificate(await readFile(certificateFiles.cert));
    const key=createPrivateKey(await readFile(certificateFiles.key));
    assert.ok(certificate.checkPrivateKey(key),'CERTIFICATE_KEY_MISMATCH');
    assert.ok(certificate.checkHost('dramago.cc'),'ROOT_DOMAIN_MISMATCH');
    assert.ok(certificate.checkHost('www.dramago.cc'),'WWW_DOMAIN_MISMATCH');
    assert.ok(Date.parse(certificate.validFrom)<=Date.now(),'CERTIFICATE_NOT_YET_VALID');
    assert.ok(Date.parse(certificate.validTo)>Date.now()+86400000,'CERTIFICATE_EXPIRED_OR_EXPIRING');

    phase='manual_tls_config_prepare';
    const configuration=renderHttpsEntry({certificateFiles:{cert:'{$CREDENTIALS_DIRECTORY}/tls-cert',key:'{$CREDENTIALS_DIRECTORY}/tls-key'}});
    const configurationSha256=digest(configuration);
    const preparedDirectory=`/opt/dramago/prepared/tencent-${certificateId}-${configurationSha256.slice(0,12)}`;
    await safeDirectory('/opt/dramago/prepared',0o755);
    await safeDirectory(preparedDirectory,0o755);
    await putFile(`${preparedDirectory}/Caddyfile`,configuration,0o644);
    const caddyPath=run('/bin/sh',['-c','command -v caddy']).trim();
    const unit=renderHttpsService({caddyPath,preparedDirectory,certificatePath:certificateFiles.cert,certificateKeyPath:certificateFiles.key});
    await putFile(`${preparedDirectory}/dramago-https.service`,unit,0o644);
    phase='manual_tls_config_validation';
    const adapted=JSON.parse(run(caddyPath,['adapt','--config',`${preparedDirectory}/Caddyfile`,'--adapter','caddyfile'],{CREDENTIALS_DIRECTORY:certificateDirectory}));
    assert.equal(adapted.admin.disabled,true);
    assert.equal(adapted.logging.logs.default.writer.output,'discard');
    assert.equal(adapted.apps.tls.automation,undefined,'MANUAL_CERTIFICATE_AUTOMATION_UNEXPECTED');
    for(const server of Object.values(adapted.apps.http.servers)){
      assert.deepEqual(server.listen,['0.0.0.0:443']);
      assert.equal(server.automatic_https.disable,true);
      assert.equal(server.strict_sni_host,true);
    }
    run(caddyPath,['validate','--config',`${preparedDirectory}/Caddyfile`,'--adapter','caddyfile'],{CREDENTIALS_DIRECTORY:certificateDirectory});
    run('systemd-analyze',['verify',`${preparedDirectory}/dramago-https.service`]);
    // Exercise systemd's actual credential delivery to a temporary DynamicUser.
    // This validation process creates no public listener.
    phase='systemd_credential_delivery_validation';
    const checkUnit='dramago-tls-check-c6fbtepl';
    try{run('systemd-run',['--quiet','--wait','--collect','--pipe',`--unit=${checkUnit}`,
      '--property=DynamicUser=yes',`--property=RuntimeDirectory=${checkUnit}`,
      `--property=LoadCredential=tls-cert:${certificateFiles.cert}`,
      `--property=LoadCredential=tls-key:${certificateFiles.key}`,
      '--property=NoNewPrivileges=yes','--property=ProtectHome=yes',
      `--setenv=XDG_CONFIG_HOME=/run/${checkUnit}`,`--setenv=XDG_DATA_HOME=/run/${checkUnit}`,
      caddyPath,'validate','--config',`${preparedDirectory}/Caddyfile`,'--adapter','caddyfile']);}
    catch(error){
      // Only bounded diagnostic categories leave the host, never raw stderr.
      const detail=String(error.stderr||'')+' '+String(error.stdout||'');
      safeDiagnostic={exit_status:error.status,caddy_path:caddyPath,categories:Object.entries({
        permission_denied:/permission denied/iu,missing_path:/no such file|not found/iu,
        credential_problem:/credential/iu,property_parse_problem:/parse|property|unknown assignment/iu,
        process_exec_problem:/EXEC|execute/iu,config_load_problem:/loading|config/iu,
        environment_problem:/environment|\$CREDENTIALS_DIRECTORY/iu
      }).filter(([,pattern])=>pattern.test(detail)).map(([name])=>name)};
      throw new Error('SYSTEMD_CREDENTIAL_CHECK_FAILED');
    }
    phase='public_certificate_loopback_verification';
    transport=await startPrivateCaddyTransport('http://127.0.0.1:9000',{
      existingCertificateFiles:certificateFiles,configurationFactory:settings=>renderHttpsEntry({privateTest:settings})
    });
    const root=await transport.fetch('/',{method:'GET'});
    assert.equal(root.status,200);
    assert.match(await root.text(),/transportProfile:'web_function'/u);
    for(const route of ['/.env','/server.mjs','/backend/gate-d-auth-bridge-core.js'])assert.equal((await transport.fetch(route,{method:'GET'})).status,404);
    const anonymous=await transport.fetch('/api/session',{method:'POST',headers:{origin:'https://dramago.cc','sec-fetch-site':'same-origin','content-type':'application/json'},body:'{}'});
    assert.equal(anonymous.status,401);
    const redirect=await transport.fetch('/?from=www',{host:'www.dramago.cc',method:'GET'});
    assert.equal(redirect.status,308);assert.equal(redirect.headers.get('location'),'https://dramago.cc/?from=www');
    assert.equal((await transport.fetch('/',{host:'www.dramago.cc',servername:'dramago.cc',method:'GET'})).status,421);
    const caddyVersion=transport.version;
    await transport.close();transport=null;
    phase='inactive_service_install';
    await putFile('/etc/systemd/system/dramago-https.service',unit,0o644);
    run('systemctl',['daemon-reload']);
    assert.equal(serviceActive('dramago-https.service'),'inactive');
    assert.notEqual(serviceEnabled(),'enabled');
    assert.equal(serviceActive('caddy.service'),originalCaddyState,'EXISTING_CADDY_STATE_CHANGED');
    assert.equal(run('systemctl',['is-active','dramago-preview.service']).trim(),'active');
    assert.equal(run('ss',['-H','-lnt','sport = :443']).trim(),'','PUBLIC_443_CHANGED');
    assert.equal(await exists('/etc/dramago/https-release-approved'),false,'RELEASE_MARKER_CREATED');
    const result={schema:'dramago-tencent-certificate-install-v1',pass:true,checked_at:new Date().toISOString(),
      certificate_id:certificateId,certificate_domains:['dramago.cc','www.dramago.cc'],certificate_valid_from:new Date(certificate.validFrom).toISOString(),
      certificate_valid_until:new Date(certificate.validTo).toISOString(),certificate_fingerprint_sha256:certificate.fingerprint256,
      archive_sha256:archiveSha256,certificate_directory:certificateDirectory,private_files_mode:'0600',private_directory_mode:'0700',
      certificate_key_matches:true,systemd_credentials_validated:true,default_public_ca_trust_verified:true,
      root_status:200,www_redirect_status:308,sni_mismatch_status:421,anonymous_status:401,backend_files_status:404,caddy_version:caddyVersion,
      configuration_sha256:configurationSha256,service_sha256:digest(unit),prepared_directory:preparedDirectory,
      service_installed:true,service_started:false,service_enabled:false,public_listener_started:false,public_ports_changed:false,
      existing_caddy_changed:false,real_cloud_auth:false,real_provider_calls:0,requires_release_review:true,
      renewal:'Manually installed certificate; renew and redeploy before expiry'};
    await putFile(`${preparedDirectory}/manifest.json`,JSON.stringify({...result,checked_at:undefined},null,2)+'\n',0o644);
    console.log(JSON.stringify(result));
    return result;
  }finally{
    await transport?.close();
    const resolved=await realpath(temporary);
    assert.ok(resolved.startsWith(path.join(os.tmpdir(),'dramago-cert-prepare-')),'UNSAFE_TEMP_CLEANUP');
    await rm(resolved,{recursive:true,force:true});
  }
}
if(process.argv.includes('--install')){
  try{await installTencentCertificate();}
  catch{console.log(JSON.stringify({schema:'dramago-tencent-certificate-install-v1',pass:false,error:'CERTIFICATE_INSTALL_OR_VALIDATION_FAILED',phase,safe_diagnostic:safeDiagnostic,public_activation_requested:false}));process.exitCode=1;}
}

DRAMAGO_CERT_FILE_2
node "$cert_work/lighthouse-tencent-certificate.mjs" --install
