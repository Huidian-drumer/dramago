import assert from 'node:assert/strict';
import path from 'node:path';
const ICACLS='C:\\Windows\\System32\\icacls.exe';
const ENVIRONMENT_NAMES=['SystemRoot','WINDIR','PATH','TEMP','TMP','USERPROFILE','LOCALAPPDATA','PROGRAMDATA'];
export const sshClientEnvironment=()=>Object.fromEntries(ENVIRONMENT_NAMES.filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
const psQuote=value=>"'"+String(value).replaceAll("'","''")+"'";
export function privateFileAclScript(file,sid){
  assert.equal(typeof file,'string');assert.ok(path.isAbsolute(file)&&!/[\0\r\n]/u.test(file));
  assert.match(sid,/^S-1-[0-9-]+$/u);
  return [
    '$ErrorActionPreference="Stop"',
    '$env:PATHEXT=".EXE"',
    '$sid=[Security.Principal.SecurityIdentifier]::new('+psQuote(sid)+')',
    '$before=Get-Acl -LiteralPath '+psQuote(file),
    'if($before.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value){throw "PRIVATE_KEY_ACL_REJECTED"}',
    '& '+psQuote(ICACLS)+' '+psQuote(file)+' /reset | Out-Null',
    'if($LASTEXITCODE -ne 0){throw "PRIVATE_KEY_ACL_REJECTED"}',
    '& '+psQuote(ICACLS)+' '+psQuote(file)+' /inheritance:r /grant:r ("*"+$sid.Value+":R") | Out-Null',
    'if($LASTEXITCODE -ne 0){throw "PRIVATE_KEY_ACL_REJECTED"}',
    '$actual=Get-Acl -LiteralPath '+psQuote(file),
    '$rules=@($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))',
    '$expected=[Security.AccessControl.FileSystemRights]::Read -bor [Security.AccessControl.FileSystemRights]::Synchronize',
    'if(-not $actual.AreAccessRulesProtected -or $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1){throw "PRIVATE_KEY_ACL_REJECTED"}',
    'if($rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].IsInherited -or $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $rules[0].FileSystemRights -ne $expected){throw "PRIVATE_KEY_ACL_REJECTED"}'
  ].join(';');
}
