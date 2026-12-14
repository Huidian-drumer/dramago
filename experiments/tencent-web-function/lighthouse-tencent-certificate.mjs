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
