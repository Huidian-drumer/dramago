import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {privateFileAclScript,sshClientEnvironment} from '../scripts/lib/private-file-acl.mjs';

const PS='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const q=value=>"'"+String(value).replaceAll("'","''")+"'";
const ICACLS='C:\\Windows\\System32\\icacls.exe';
const native=(exe,args)=>execFileSync(exe,args,{encoding:'utf8',env:sshClientEnvironment(),windowsHide:true,timeout:10000,stdio:['ignore','pipe','pipe']});
const powershell=code=>native(PS,['-NoProfile','-NonInteractive','-Command',code]);

test('private-file ACL accepts Windows Read plus Synchronize while granting only the current SID', {skip:process.platform!=='win32'},async t=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'dramago ordinary acl ')),file=path.join(folder,'ordinary-fixture.txt');
  t.after(async()=>{
    assert.equal(path.dirname(path.resolve(folder)),path.resolve(os.tmpdir()));
    assert.ok(path.basename(folder).startsWith('dramago ordinary acl '));
    await rm(folder,{recursive:true,force:true});
  });
  const content='Ordinary non-secret ACL regression fixture; not an SSH key.\n';
  await writeFile(file,content);
  const sid=powershell('[Security.Principal.WindowsIdentity]::GetCurrent().User.Value').trim();
  assert.match(sid,/^S-1-[0-9-]+$/u);
  native(ICACLS,[folder,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F','*S-1-5-32-544:(OI)(CI)F']);
  native(ICACLS,[file,'/inheritance:r','/grant:r','*'+sid+':F','*S-1-5-18:F','*S-1-5-32-544:F']);
  powershell(privateFileAclScript(file,sid));
  const report=JSON.parse(powershell([
    '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User',
    '$acl=Get-Acl -LiteralPath '+q(file),
    '$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))',
    '$expected=[Security.AccessControl.FileSystemRights]::Read -bor [Security.AccessControl.FileSystemRights]::Synchronize',
    '[pscustomobject]@{protected=$acl.AreAccessRulesProtected;owner_current=($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $sid.Value);rules=$rules.Count;principal_current=($rules[0].IdentityReference.Value -eq $sid.Value);inherited=$rules[0].IsInherited;allow=($rules[0].AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow);exact_read_and_sync=($rules[0].FileSystemRights -eq $expected)} | ConvertTo-Json -Compress'
  ].join(';')));
  assert.deepEqual(report,{protected:true,owner_current:true,rules:1,principal_current:true,inherited:false,allow:true,exact_read_and_sync:true});
  assert.equal(await readFile(file,'utf8'),content);
});

