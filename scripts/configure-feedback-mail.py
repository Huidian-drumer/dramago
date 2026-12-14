"""Interactive root-only QQ SMTP credential setup. Never use TAT or argv for secrets."""
import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import time
import uuid
from datetime import datetime,timezone
from pathlib import Path

APP='dramago-preview.service'
TLS='dramago-https.service'
CADDY='caddy.service'
USER=os.environ.get('DRAMAGO_FEEDBACK_SMTP_USER','').lower()
SOURCE=Path('/etc/dramago/feedback/smtp-pass')
CONFIG=SOURCE.parent/'configuration.json'
DROPIN=Path('/etc/systemd/system/dramago-preview.service.d/zzzzz-feedback-mail.conf')
MARKER=Path('/etc/dramago/https-release-approved')
DROPIN_BYTES=b'[Service]\nLoadCredential=feedback-smtp-pass:/etc/dramago/feedback/smtp-pass\n'
ENV={'PATH':'/usr/bin:/bin','LANG':'C.UTF-8'}
VERIFY_JS=r"""
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
let transport=null,password=null;
try{
  const {createTransport}=await import(pathToFileURL(process.argv[1]).href);
  password=readFileSync(0,'utf8');
  transport=createTransport({host:'smtp.qq.com',port:465,secure:true,
    auth:{user:process.env.DRAMAGO_FEEDBACK_SMTP_USER,pass:password},
    tls:{rejectUnauthorized:true,minVersion:'TLSv1.2',servername:'smtp.qq.com'},
    pool:false,connectionTimeout:10000,greetingTimeout:10000,socketTimeout:20000,
    logger:false,debug:false,disableFileAccess:true,disableUrlAccess:true});
  password=null;await transport.verify();
}catch{process.exitCode=1;}
finally{password=null;try{transport?.close();}catch{}}
"""

class CheckFailure(Exception):
    pass

class SafeArgumentParser(argparse.ArgumentParser):
    def error(self,message):
        # argparse normally echoes unknown argv. Never echo a pasted code.
        print(json.dumps({'pass':False,'error':'INVALID_ARGUMENTS_USE_HELP','secret_printed':False}))
        raise SystemExit(2)

def require(value,code):
    if not value:
        raise CheckFailure(code)

def digest(value):
    return hashlib.sha256(value).hexdigest()

def targets(release,manifest_sha):
    require(isinstance(release,str) and re.fullmatch(r'/opt/dramago/releases/web-private-[a-f0-9]{12}',release) is not None,'INVALID_RELEASE_ARGUMENT')
    require(isinstance(manifest_sha,str) and re.fullmatch(r'[a-f0-9]{64}',manifest_sha) is not None,'INVALID_MANIFEST_ARGUMENT')
    require(release.endswith(manifest_sha[:12]),'RELEASE_MANIFEST_PREFIX_MISMATCH')
    return Path(release),manifest_sha

def configure(release,manifest_sha,resume=False,ops=None):
    targets(release,manifest_sha)
    o=ops if ops is not None else LinuxOps()
    secret=None
    try:
        o.guard(release,manifest_sha);before=o.snapshot();o.initial_files(resume)
        if resume:
            secret=o.read_owned(release,manifest_sha,before);o.smtp_verify(secret);secret=None
            require(o.snapshot()==before,'PUBLIC_CONFIGURATION_CHANGED')
            health=o.health();receipt=o.receipt(None,True)
            return {'pass':True,'resumed':True,'smtp_verified':True,'email_sent':False,'services_restarted':False,'health':health,'receipt':receipt}
        secret=o.prompt()
        require(isinstance(secret,bytes) and 8<=len(secret)<=1000 and re.fullmatch(rb'[\x21-\x7e]+',secret) is not None,'SMTP_CODE_FORMAT_INVALID')
        o.smtp_verify(secret)
        require(o.snapshot()==before,'PUBLIC_CONFIGURATION_CHANGED')
        record={'schema':'dramago-feedback-configuration-v1','token':uuid.uuid4().hex,'phase':'prepared','release':release,'manifest_sha256':manifest_sha,
          'source':str(SOURCE),'source_sha256':digest(secret),'dropin':str(DROPIN),'dropin_sha256':digest(DROPIN_BYTES),'before':before,'created_at':datetime.now(timezone.utc).isoformat()}
        try:
            o.write_config(record);o.create_source(secret);secret=None;o.create_dropin();o.reload()
            record['restart_attempted']=True;o.restart_app();o.confirm_credential();o.start_tls()
            require(o.snapshot()==before,'PUBLIC_CONFIGURATION_CHANGED');health=o.health()
            record['phase']='complete';o.write_config(record);receipt=o.receipt(record,True)
            return {'pass':True,'resumed':False,'smtp_verified':True,'email_sent':False,'services_restarted':True,'health':health,'receipt':receipt}
        except BaseException as error:
            rollback='manual_review_required'
            try:rollback=o.rollback(record,before)
            except BaseException:pass
            code=str(error) if isinstance(error,CheckFailure) else 'FEEDBACK_CONFIGURATION_FAILED'
            receipt=None
            try:receipt=o.receipt(record,False,code,rollback)
            except BaseException:pass
            failure=CheckFailure(code);failure.rollback=rollback;failure.receipt=receipt;raise failure from None
    finally:
        secret=None
        if hasattr(o,'close'):o.close()

def secure_metadata(value,private=False,directory=False):
    require(not stat.S_ISLNK(value.st_mode) and value.st_uid==0,'UNSAFE_ROOT_OWNERSHIP')
    require((stat.S_ISDIR if directory else stat.S_ISREG)(value.st_mode),'UNSAFE_FILE_TYPE')
    require(not stat.S_IMODE(value.st_mode)&0o022,'UNSAFE_WRITABLE_PATH')
    if private:require(stat.S_IMODE(value.st_mode)==(0o700 if directory else 0o600),'PRIVATE_PERMISSIONS_REQUIRED')
    if not directory:require(value.st_nlink==1,'HARDLINK_REJECTED')

class LinuxOps:
    def __init__(self):
        self.lock_fd=None;self.config_hashes=set();self.release=None;self.manifest_sha=None
    def chain(self,directory):
        for item in [*reversed(directory.parents),directory]:secure_metadata(item.lstat(),directory=True)
    def read(self,file,limit=8_000_000,private=False):
        self.chain(file.parent);metadata=file.lstat();secure_metadata(metadata,private=private)
        require(metadata.st_size<=limit,'FILE_SIZE_REJECTED')
        fd=os.open(file,os.O_RDONLY|os.O_NOFOLLOW)
        with os.fdopen(fd,'rb') as stream:
            opened=os.fstat(stream.fileno());secure_metadata(opened,private=private)
            require((opened.st_dev,opened.st_ino)==(metadata.st_dev,metadata.st_ino),'FILE_CHANGED_DURING_OPEN')
            value=stream.read(limit+1);require(len(value)<=limit,'FILE_SIZE_REJECTED');return value
    def exclusive(self,file,value,mode=0o600):
        self.chain(file.parent);fd=os.open(file,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,mode)
        with os.fdopen(fd,'wb') as output:
            os.fchmod(output.fileno(),mode);output.write(value);output.flush();os.fsync(output.fileno())
        self.sync_directory(file.parent)
    def sync_directory(self,directory):
        fd=os.open(directory,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
        try:os.fsync(fd)
        finally:os.close(fd)
    def ctl(self,*args):
        try:
            result=subprocess.run(['/usr/bin/systemctl',*args],stdin=subprocess.DEVNULL,capture_output=True,env=ENV,timeout=45)
        except Exception:raise CheckFailure('SYSTEMCTL_FAILED') from None
        require(result.returncode==0,'SYSTEMCTL_FAILED');return result.stdout.decode('utf8',errors='replace').strip()
    def prop(self,unit,name):return self.ctl('show',unit,'--property='+name,'--value')
    def guard(self,release,manifest_sha):
        require(re.fullmatch(r'[a-z0-9][a-z0-9._-]{0,63}@qq\.com',USER) is not None,'INVALID_FEEDBACK_SMTP_USER')
        require(sys.platform.startswith('linux') and hasattr(os,'geteuid') and os.geteuid()==0,'ROOT_REQUIRED')
        require(sys.stdin.isatty() and sys.stderr.isatty(),'INTERACTIVE_TERMINAL_REQUIRED')
        import resource,fcntl
        resource.setrlimit(resource.RLIMIT_CORE,(0,0));os.umask(0o077)
        self.release,self.manifest_sha=targets(release,manifest_sha);self.verify_release()
        marker=json.loads(self.read(MARKER,65536));require(marker.get('manifest_sha256')==manifest_sha,'RELEASE_MARKER_MISMATCH')
        require(self.prop(APP,'WorkingDirectory')==release,'CURRENT_RELEASE_MISMATCH')
        self.chain(SOURCE.parent.parent)
        if not SOURCE.parent.exists():SOURCE.parent.mkdir(mode=0o700)
        secure_metadata(SOURCE.parent.lstat(),private=True,directory=True)
        lock=SOURCE.parent/'.configure.lock';self.lock_fd=os.open(lock,os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
        secure_metadata(os.fstat(self.lock_fd),private=True)
        try:fcntl.flock(self.lock_fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError:raise CheckFailure('ANOTHER_CONFIGURATION_RUNNING') from None
    def verify_release(self):
        self.chain(self.release);raw=self.read(Path(str(self.release)+'.manifest.json'),2_000_000)
        require(digest(raw)==self.manifest_sha,'RELEASE_MANIFEST_MISMATCH');manifest=json.loads(raw)
        require(manifest.get('schema')=='dramago-web-function-package-v1' and isinstance(manifest.get('files'),dict),'RELEASE_MANIFEST_INVALID')
        expected=manifest['files'];require(0<len(expected)<=512,'RELEASE_FILE_COUNT_REJECTED')
        found=[]
        for current,dirs,files in os.walk(self.release,followlinks=False):
            self.chain(Path(current))
            for name in dirs:self.chain(Path(current,name))
            found.extend(Path(current,name).relative_to(self.release).as_posix() for name in files)
        require(sorted(found)==sorted(expected),'RELEASE_FILE_SET_CHANGED')
        for name,item in expected.items():
            require(re.fullmatch(r'[A-Za-z0-9_./-]+',name) is not None and all(p not in ('','.','..') for p in name.split('/')),'UNSAFE_MANIFEST_PATH')
            value=self.read(self.release.joinpath(*name.split('/')));require(len(value)==item.get('bytes') and digest(value)==item.get('sha256'),'RELEASE_FILE_HASH_CHANGED')
        self.vendor=self.release/'backend/vendor/nodemailer-10.5.0/dist/esm/nodemailer.js'
        require(self.vendor.relative_to(self.release).as_posix() in expected,'PINNED_SMTP_VENDOR_MISSING')
        package=json.loads(self.read(self.release/'backend/vendor/nodemailer-10.5.0/package.json',65536))
        require(package.get('name')=='nodemailer' and package.get('version')=='10.5.0','PINNED_SMTP_VENDOR_CHANGED')
    def snapshot(self,allow_inactive=False,allow_reload=False):
        require(json.loads(self.read(MARKER,65536)).get('manifest_sha256')==self.manifest_sha,'RELEASE_MARKER_MISMATCH')
        require(digest(self.read(Path(str(self.release)+'.manifest.json'),2_000_000))==self.manifest_sha,'RELEASE_MANIFEST_MISMATCH')
        result={}
        for unit in (APP,TLS,CADDY):
            if not allow_inactive:require(self.ctl('is-active',unit)=='active','SERVICE_NOT_ACTIVE')
            if not allow_reload:require(self.prop(unit,'NeedDaemonReload')=='no','UNIT_RELOAD_PENDING')
            fragment=self.prop(unit,'FragmentPath');loaded=self.prop(unit,'DropInPaths').split()
            if unit in (APP,TLS):require(fragment=='/etc/systemd/system/'+unit,'UNEXPECTED_UNIT_FRAGMENT')
            paths={fragment,*loaded};drop_directory=Path('/etc/systemd/system')/(unit+'.d')
            if drop_directory.exists():
                self.chain(drop_directory);paths.update(str(p) for p in drop_directory.glob('*.conf'))
            hashes={}
            for item in sorted(paths):
                if item==str(DROPIN):continue
                target=Path(item).resolve(strict=True)
                require(any(target.is_relative_to(Path(p)) for p in ['/etc/systemd/system','/usr/lib/systemd/system']),'UNSAFE_UNIT_CONFIGURATION')
                content=self.read(target,65536);hashes[str(target)]=digest(content)
                if unit==APP:
                    for line in content.decode('utf8').splitlines():
                        if re.match(r'\s*LoadCredential(?:Encrypted)?\s*=',line):require(not re.search(r'(?:^|[=\s])feedback-smtp-pass(?::|\s|$)',line),'CONFLICTING_SMTP_CREDENTIAL_REFERENCE')
            result[unit]={'fragment':fragment,'working_directory':self.prop(unit,'WorkingDirectory'),'configuration_sha256':hashes,'enabled':self.ctl('is-enabled',unit)}
        require(result[APP]['working_directory']==str(self.release),'CURRENT_RELEASE_MISMATCH')
        result['http_configuration_sha256']=digest(self.read(Path('/etc/caddy/Caddyfile'),65536))
        return result
    def initial_files(self,resume):
        present=[p.exists() or p.is_symlink() for p in (SOURCE,DROPIN,CONFIG)]
        if resume:require(all(present),'OWNED_COMPLETE_CONFIGURATION_REQUIRED')
        else:require(not any(present),'EXISTING_CONFIGURATION_NOT_OVERWRITTEN')
    def prompt(self):
        import getpass,warnings
        print('请仅在当前腾讯官方交互终端输入QQ邮箱SMTP授权码；输入隐藏，不发送测试邮件。',file=sys.stderr)
        with warnings.catch_warnings():
            warnings.simplefilter('error',getpass.GetPassWarning)
            try:return getpass.getpass('QQ SMTP授权码（隐藏输入）：').encode('ascii')
            except (UnicodeError,getpass.GetPassWarning):raise CheckFailure('HIDDEN_INPUT_REQUIRED') from None
    def smtp_verify(self,value):
        # No credential in argv, environment, stdout, stderr, log or temporary file.
        try:
            result=subprocess.run(['/usr/bin/node','--input-type=module','--eval',VERIFY_JS,str(self.vendor)],input=value,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,env={**ENV,'DRAMAGO_FEEDBACK_SMTP_USER':USER},timeout=35)
        except Exception:raise CheckFailure('SMTP_VERIFICATION_FAILED') from None
        require(result.returncode==0,'SMTP_VERIFICATION_FAILED')
    def write_config(self,record):
        value=json.dumps(record,sort_keys=True,separators=(',',':')).encode();self.config_hashes.add(digest(value))
        if not CONFIG.exists() and not CONFIG.is_symlink():self.exclusive(CONFIG,value);return
        require(digest(self.read(CONFIG,262144,private=True)) in self.config_hashes,'CONFIGURATION_OWNERSHIP_CHANGED')
        temporary=CONFIG.with_name('.configuration-'+uuid.uuid4().hex)
        try:self.exclusive(temporary,value);os.replace(temporary,CONFIG);self.sync_directory(CONFIG.parent)
        finally:
            if temporary.exists():temporary.unlink()
    def create_source(self,value):self.exclusive(SOURCE,value)
    def create_dropin(self):
        self.chain(DROPIN.parent.parent)
        if not DROPIN.parent.exists():DROPIN.parent.mkdir(mode=0o755)
        self.exclusive(DROPIN,DROPIN_BYTES,0o644)
    def read_owned(self,release,manifest_sha,before):
        record=json.loads(self.read(CONFIG,262144,private=True));require(record.get('schema')=='dramago-feedback-configuration-v1' and record.get('phase')=='complete' and record.get('release')==release and record.get('manifest_sha256')==manifest_sha and record.get('before')==before,'OWNED_COMPLETE_CONFIGURATION_REQUIRED')
        require(record.get('source')==str(SOURCE) and record.get('dropin')==str(DROPIN) and record.get('dropin_sha256')==digest(DROPIN_BYTES),'OWNERSHIP_CHANGED')
        require(self.read(DROPIN,65536)==DROPIN_BYTES and str(DROPIN) in self.prop(APP,'DropInPaths').split(),'OWNERSHIP_CHANGED')
        value=self.read(SOURCE,1024,private=True);require(digest(value)==record.get('source_sha256'),'OWNERSHIP_CHANGED');return value
    def reload(self):self.ctl('daemon-reload')
    def restart_app(self):self.ctl('restart',APP)
    def confirm_credential(self):
        require(str(DROPIN) in self.prop(APP,'DropInPaths').split(),'SMTP_CREDENTIAL_DROPIN_NOT_LOADED')
        require(self.read(DROPIN,65536)==DROPIN_BYTES,'SMTP_CREDENTIAL_DROPIN_CHANGED')
        # The reference is mandatory, so systemd must load the source before
        # ExecStart. Do not assume its runtime mount is visible from the host.
    def start_tls(self):self.ctl('start',TLS)
    def health(self):
        deadline=time.monotonic()+30
        while True:
            try:return self.health_once()
            except CheckFailure:
                if time.monotonic()>=deadline:raise
                time.sleep(.5)
    def health_once(self):
        import http.client,socket,ssl
        result={}
        for transport,port in [('http',9000),('tls',443)]:
            checked={}
            for name,route,method,wanted in [('index','/','GET',200),('anonymous','/api/session','POST',401),('private_file','/backend/gate-d-auth-bridge-core.js','GET',404)]:
                connection=http.client.HTTPConnection('127.0.0.1',port,timeout=5)
                try:
                    if transport=='tls':connection.sock=ssl.create_default_context().wrap_socket(socket.create_connection(('127.0.0.1',port),timeout=5),server_hostname='dramago.cc')
                    connection.request(method,route,body='{}' if method=='POST' else None,headers={'Host':'dramago.cc','Origin':'https://dramago.cc','Sec-Fetch-Site':'same-origin','Content-Type':'application/json'})
                    response=connection.getresponse();require(response.status==wanted,'HEALTH_CHECK_FAILED');response.read(2_000_001);checked[name]=response.status
                except CheckFailure:raise
                except Exception:raise CheckFailure('HEALTH_CHECK_FAILED') from None
                finally:connection.close()
            result[transport]=checked
        return result
    def rollback(self,record,before):
        # Validate every own artifact and unrelated configuration before mutation.
        require(self.snapshot(allow_inactive=True,allow_reload=True)==before,'ROLLBACK_PUBLIC_CONFIGURATION_CHANGED')
        artifacts=[]
        for file,wanted,private,limit in [(DROPIN,digest(DROPIN_BYTES),False,65536),(SOURCE,record['source_sha256'],True,1024)]:
            if file.exists() or file.is_symlink():require(digest(self.read(file,limit,private))==wanted,'ROLLBACK_OWNERSHIP_CHANGED');artifacts.append(file)
        if CONFIG.exists() or CONFIG.is_symlink():
            value=self.read(CONFIG,262144,private=True);require(digest(value) in self.config_hashes and json.loads(value).get('token')==record['token'],'ROLLBACK_OWNERSHIP_CHANGED');artifacts.append(CONFIG)
        restart=DROPIN in artifacts or record.get('restart_attempted') is True
        for file in artifacts:file.unlink();self.sync_directory(file.parent)
        if restart:self.reload();self.restart_app();self.start_tls()
        require(self.snapshot()==before,'ROLLBACK_POSTCHECK_FAILED');self.health();return 'restored_without_feedback'
    def receipt(self,record,success,error=None,rollback=None):
        # Derived credential hashes remain in the private configuration record;
        # attempt receipts/output contain neither the code nor its hash.
        value={'schema':'dramago-feedback-configuration-attempt-v1','pass':success,'release':str(self.release),'manifest_sha256':self.manifest_sha,
          'smtp_user':USER,'email_sent':False,'error':error,'rollback':rollback,'at':datetime.now(timezone.utc).isoformat()}
        target=SOURCE.parent/('attempt-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid.uuid4().hex[:8]+'.json')
        self.exclusive(target,json.dumps(value,separators=(',',':')).encode());return str(target)
    def close(self):
        if self.lock_fd is not None:os.close(self.lock_fd);self.lock_fd=None

def self_test():
    """All I/O below is synthetic. This branch never constructs LinuxOps."""
    import unittest
    release='/opt/dramago/releases/web-private-'+'a'*12
    sha='a'*64
    secret=b'synthetic-only-smtp-code'

    class FakeOps:
        def __init__(self):
            self.events=[]
            self.files={}
            self.fail=None
            self.root=True
            self.tty=True
            self.drift=False
            self.status='healthy'
            self.current={'release':release,'trusted_public_configuration':'unchanged'}
        def guard(self,release_arg,sha_arg):
            require(self.root,'ROOT_REQUIRED');require(self.tty,'INTERACTIVE_TERMINAL_REQUIRED')
            require(release_arg==release and sha_arg==sha,'CURRENT_RELEASE_MISMATCH')
            self.events.append('guard')
        def snapshot(self):
            self.events.append('snapshot')
            return dict(self.current)
        def initial_files(self,resume):
            if resume:
                require(set(self.files)=={'source','dropin','config'},'OWNED_COMPLETE_CONFIGURATION_REQUIRED')
                require(self.files['config']['phase']=='complete','OWNED_COMPLETE_CONFIGURATION_REQUIRED')
            else:
                require(not self.files,'EXISTING_CONFIGURATION_NOT_OVERWRITTEN')
        def prompt(self):
            self.events.append('prompt');return secret
        def read_owned(self,release_arg,sha_arg,before):
            require(not self.drift,'OWNERSHIP_CHANGED')
            return self.files['source']
        def smtp_verify(self,value):
            require(value==secret,'UNEXPECTED_SECRET')
            self.events.append('smtp_verify')
            if self.fail=='smtp':raise CheckFailure('SMTP_VERIFICATION_FAILED')
        def write_config(self,record):
            self.events.append('write_config');self.files['config']=dict(record)
        def create_source(self,value):
            self.events.append('create_source');self.files['source']=value
        def create_dropin(self):
            self.events.append('create_dropin');self.files['dropin']=DROPIN_BYTES
        def reload(self):self.events.append('reload')
        def restart_app(self):
            self.events.append('restart_app')
            if self.fail=='restart':raise CheckFailure('APP_RESTART_FAILED')
        def start_tls(self):self.events.append('start_tls')
        def confirm_credential(self):self.events.append('credential_delivered')
        def health(self):
            self.events.append('health')
            if self.fail=='health':
                if self.drift:self.files['dropin']=b'unrelated change'
                raise CheckFailure('HEALTH_CHECK_FAILED')
            return {'http':{'index':200,'anonymous':401,'private_file':404},'tls':{'index':200,'anonymous':401,'private_file':404}}
        def rollback(self,record,before):
            self.events.append('rollback_validate')
            require(self.files.get('dropin',DROPIN_BYTES)==DROPIN_BYTES and not self.drift,'ROLLBACK_OWNERSHIP_CHANGED')
            self.files.clear();self.events.extend(['remove_own_files','reload','restart_app','start_tls','health'])
            return 'restored_without_feedback'
        def receipt(self,record,success,error=None,rollback=None):
            self.events.append('receipt')
            return '/etc/dramago/feedback/attempt-synthetic.json'

    class Tests(unittest.TestCase):
        def test_invalid_codes_never_reach_smtp_or_disk(self):
            for value in (b'',b'has whitespace',b'line\nbreak',b'x'*1001):
                o=FakeOps();o.prompt=lambda:value
                with self.assertRaisesRegex(CheckFailure,'^SMTP_CODE_FORMAT_INVALID$'):configure(release,sha,ops=o)
                self.assertNotIn('smtp_verify',o.events);self.assertFalse(o.files)
        def test_invalid_argv_never_echoes_a_pasted_code(self):
            from contextlib import redirect_stdout
            from io import StringIO
            output=StringIO();parser=SafeArgumentParser(add_help=False)
            with redirect_stdout(output),self.assertRaises(SystemExit):parser.parse_args(['--password',secret.decode()])
            self.assertNotIn(secret.decode(),output.getvalue());self.assertIn('INVALID_ARGUMENTS_USE_HELP',output.getvalue())
        def test_metadata_rejects_symlinks_nonroot_writable_modes_and_hardlinks(self):
            from types import SimpleNamespace
            def metadata(mode=stat.S_IFREG|0o600,uid=0,links=1):return SimpleNamespace(st_mode=mode,st_uid=uid,st_nlink=links)
            secure_metadata(metadata(),private=True)
            secure_metadata(metadata(stat.S_IFDIR|0o700),private=True,directory=True)
            for value in [metadata(stat.S_IFLNK|0o600),metadata(uid=1000),metadata(stat.S_IFREG|0o644),metadata(links=2),metadata(stat.S_IFREG|0o622)]:
                with self.assertRaises(CheckFailure):secure_metadata(value,private=True)
        def test_real_verify_runner_passes_secret_only_in_anonymous_stdin(self):
            from types import SimpleNamespace
            from unittest.mock import patch
            o=LinuxOps();o.vendor=Path('/synthetic/fixed-vendor/nodemailer.js')
            with patch('subprocess.run',return_value=SimpleNamespace(returncode=0)) as run:
                o.smtp_verify(secret)
            args,kwargs=run.call_args
            self.assertNotIn(secret.decode(),str(args));self.assertNotIn(secret.decode(),str(kwargs['env']))
            self.assertEqual(kwargs['input'],secret);self.assertEqual(kwargs['stdout'],subprocess.DEVNULL);self.assertEqual(kwargs['stderr'],subprocess.DEVNULL)
            self.assertNotIn('sendMail',VERIFY_JS);self.assertIn('await transport.verify()',VERIFY_JS);self.assertIn('rejectUnauthorized:true',VERIFY_JS)
            with patch('subprocess.run',return_value=SimpleNamespace(returncode=1)):
                with self.assertRaisesRegex(CheckFailure,'^SMTP_VERIFICATION_FAILED$'):o.smtp_verify(secret)
        def test_exact_targets(self):
            self.assertEqual(targets(release,sha),(Path(release),sha))
            for bad_path,bad_sha in [(release+'/../x',sha),(release+'x',sha),('/tmp/web-private-'+'a'*12,sha),(release,'b'*64),(release,sha.upper()),(release,sha[:-1])]:
                with self.assertRaises(CheckFailure):targets(bad_path,bad_sha)
        def test_verify_precedes_every_install_and_tls_follows_restart(self):
            o=FakeOps();r=configure(release,sha,ops=o)
            self.assertIsInstance(r,dict)
            self.assertTrue(r['pass']);self.assertEqual(o.files['source'],secret)
            self.assertLess(o.events.index('smtp_verify'),o.events.index('create_source'))
            self.assertLess(o.events.index('create_source'),o.events.index('create_dropin'))
            self.assertLess(o.events.index('restart_app'),o.events.index('start_tls'))
            self.assertNotIn(secret.decode(),json.dumps(r))
        def test_no_input_or_mutation_without_root_and_tty(self):
            for field in ('root','tty'):
                o=FakeOps();setattr(o,field,False)
                with self.assertRaises(CheckFailure):configure(release,sha,ops=o)
                self.assertNotIn('prompt',o.events);self.assertFalse(o.files)
        def test_smtp_failure_never_installs_credential_or_dropin(self):
            o=FakeOps();o.fail='smtp'
            with self.assertRaises(CheckFailure):configure(release,sha,ops=o)
            self.assertFalse(o.files);self.assertNotIn('restart_app',o.events)
        def test_existing_files_are_never_overwritten(self):
            o=FakeOps();o.files['source']=b'unknown existing'
            with self.assertRaises(CheckFailure):configure(release,sha,ops=o)
            self.assertEqual(o.files,{'source':b'unknown existing'});self.assertNotIn('prompt',o.events)
        def test_health_failure_restores_app_and_explicitly_starts_tls(self):
            o=FakeOps();o.fail='health'
            with self.assertRaises(CheckFailure):configure(release,sha,ops=o)
            self.assertFalse(o.files);self.assertIn('rollback_validate',o.events)
            self.assertEqual(o.events[-5:],['reload','restart_app','start_tls','health','receipt'])
        def test_drift_refuses_destructive_rollback(self):
            o=FakeOps();o.fail='health';o.drift=True
            with self.assertRaises(CheckFailure):configure(release,sha,ops=o)
            self.assertEqual(o.files['dropin'],b'unrelated change');self.assertNotIn('remove_own_files',o.events)
        def test_resume_complete_owned_configuration_uses_no_write_or_restart(self):
            o=FakeOps();configure(release,sha,ops=o);o.events.clear()
            r=configure(release,sha,resume=True,ops=o)
            self.assertIsInstance(r,dict)
            self.assertTrue(r['pass']);self.assertTrue(r['resumed'])
            self.assertNotIn('prompt',o.events);self.assertNotIn('create_source',o.events);self.assertNotIn('restart_app',o.events)
        def test_resume_missing_or_changed_ownership_is_rejected(self):
            o=FakeOps();o.files['source']=secret
            with self.assertRaises(CheckFailure):configure(release,sha,resume=True,ops=o)
            o=FakeOps();configure(release,sha,ops=o);o.drift=True
            with self.assertRaises(CheckFailure):configure(release,sha,resume=True,ops=o)

    suite=unittest.defaultTestLoader.loadTestsFromTestCase(Tests)
    result=unittest.TextTestRunner(verbosity=2).run(suite)
    return result.wasSuccessful()

if __name__=='__main__':
    if sys.argv[1:]==['--self-test']:
        sys.exit(0 if self_test() else 1)
    parser=SafeArgumentParser(description='在腾讯官方交互终端隐藏输入QQ SMTP授权码；仅verify，不发测试邮件。禁止通过TAT、聊天、命令参数或环境变量提交授权码。')
    parser.add_argument('--release',required=True)
    parser.add_argument('--manifest-sha',required=True)
    parser.add_argument('--resume',action='store_true',help='仅验证本助手已完成且归属/哈希未变的配置；不覆盖或重启。中断/漂移须人工检查。')
    args=parser.parse_args()
    try:print(json.dumps(configure(args.release,args.manifest_sha,args.resume),separators=(',',':')))
    except BaseException as error:
        value={'pass':False,'error':str(error) if isinstance(error,CheckFailure) else 'FEEDBACK_CONFIGURATION_FAILED','secret_printed':False}
        if hasattr(error,'rollback'):value['rollback']=error.rollback;value['receipt']=error.receipt
        print(json.dumps(value,separators=(',',':')));sys.exit(1)
