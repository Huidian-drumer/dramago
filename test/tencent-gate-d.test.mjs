import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {readFile} from 'node:fs/promises';
const require=createRequire(import.meta.url);
const core=require('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js');

const routes=[
  {role:'planner',provider:'deepseek',model:'deepseek-flash'},
  {role:'writer',provider:'deepseek',model:'deepseek-v4-pro'},
  {role:'format_repair_1',provider:'deepseek',model:'deepseek-v4-pro'},
  {role:'format_repair_2',provider:'deepseek',model:'deepseek-v4-pro'},
  {role:'validator',provider:'deepseek',model:'deepseek-flash'}
];

test('Gate D authorisation exposes the Windows-equivalent two bounded repair slots',()=>{
  const value=core.validateAuthorization({stages:routes.map(x=>x.role),models:routes,confirm_cost:true,confirm_disclosure:true,scenario:'writer_invalid_twice'});
  assert.equal(value.stages.length,5);assert.equal(value.targets.length,5);assert.equal(value.scenario,'writer_invalid_twice');
  assert.throws(()=>core.validateAuthorization({stages:['writer','writer'],models:[routes[1],routes[1]],confirm_cost:true,confirm_disclosure:true}),/AUTHORIZATION_SCOPE_INVALID/u);
});

test('Gate D controlled Writer repairs twice and never treats the synthetic failure as a real model result',()=>{
  const base={provider:'deepseek',model:'deepseek-v4-pro',operation:'CREATE',target_scope_type:'full',expected_output_kind:'full'};
  assert.equal(core.controlledResult({...base,role:'writer'},'writer_invalid_twice'),'not-json');
  assert.equal(core.controlledResult({...base,role:'format_repair_1'},'writer_invalid_twice'),'not-json');
  const repaired=core.controlledResult({...base,role:'format_repair_2'},'writer_invalid_twice');
  assert.equal(repaired.output_kind,'full');assert.match(repaired.content,/受控 Provider/u);
});

test('Gate D controlled Writer can fail closed after both bounded repair slots',()=>{
  const base={provider:'deepseek',model:'deepseek-v4-pro',operation:'CREATE',target_scope_type:'full',expected_output_kind:'full'};
  const value=core.validateAuthorization({stages:routes.map(x=>x.role),models:routes,confirm_cost:true,confirm_disclosure:true,scenario:'writer_invalid_all'});
  assert.equal(value.scenario,'writer_invalid_all');
  assert.equal(core.controlledResult({...base,role:'writer'},value.scenario),'not-json');
  assert.equal(core.controlledResult({...base,role:'format_repair_1'},value.scenario),'not-json');
  assert.equal(core.controlledResult({...base,role:'format_repair_2'},value.scenario),'not-json');
});

test('CloudBase login cancellation keeps a friendly Chinese message while retaining the AUTH_REQUIRED code',async()=>{
  const source=await readFile(new URL('../browser-local/tencent-cloudbase-adapter.js',import.meta.url),'utf8');
  assert.match(source,/已取消登录；正文、草稿、选区和创作要求均已保留。/u);
  assert.match(source,/code:'AUTH_REQUIRED'/u);
});

test('backup import keeps an explicit success message visible until the user chooses to refresh',async()=>{
  const source=await readFile(new URL('../browser-local/entry.mjs',import.meta.url),'utf8');
  const importBranch=source.match(/button\('导入完整备份'[\s\S]+?input\.click\(\);\}\);/u)?.[0]||'';
  assert.match(importBranch,/导入成功：已恢复/u);
  assert.doesNotMatch(importBranch,/location\.reload\(\)/u);
});

test('Gate D cloud adapter keeps metadata-only execute and exposes the isolated full Preview Provider route',async()=>{
  const source=await readFile(new URL('../browser-local/tencent-cloudbase-adapter.js',import.meta.url),'utf8');
  const entry=await readFile(new URL('../browser-local/entry.mjs',import.meta.url),'utf8');
  const aiCall=source.match(/if\(path==='\/proxy\/ai'\)[\s\S]+?\);\n\s+throw/u)?.[0]||'';
  assert.match(aiCall,/operation:/u);assert.doesNotMatch(aiCall,/body\.(context|source|candidate|memory|previous_response|api_key)/u);
  assert.doesNotMatch(source,/app\.callFunction/u);
  assert.match(source,/providerPreview:config\.providerPreview===true/u);
  assert.match(source,/if\(path==='\/proxy\/ai'\)return bridge\('\/api\/execute'/u);
  assert.match(source,/BYOK_EDGE_PRIVACY_NOT_VERIFIED/u);
  assert.match(source,/bridge\('\/api\/provider',body,true,temporaryKey\)/u);
  assert.match(entry,/authState\.ai_execution_mode==='paid'[\s\S]+?BYOK_EDGE_PRIVACY_NOT_VERIFIED/u);
  assert.match(entry,/pagehide.*credentials\.clear/u);
});

test('Gate D CloudBase function derives caller identity server-side and does not log request bodies',async()=>{
  const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/index.js',import.meta.url),'utf8');
  assert.match(source,/auth\.getUserInfo\(\)/u);assert.doesNotMatch(source,/console\.(log|error|warn)/u);assert.doesNotMatch(source,/event\.userInfo/u);
  assert.ok(source.indexOf('const existing=')<source.indexOf('if(Number(used[input.role]'));
});

test('Provider claims and state transitions are strictly bound to hashes and final states',()=>{
  const claim=core.validateProviderClaim({authorization_id:'gated_auth_12345678',request_id:'provider_request_123',role:'writer',provider:'deepseek',model:'deepseek-v4-pro',
    target:'writer:deepseek:deepseek-v4-pro',owner_hash:'a'.repeat(64),request_hash:'b'.repeat(64)});
  assert.equal(claim.target,'writer:deepseek:deepseek-v4-pro');
  assert.throws(()=>core.validateProviderClaim({...claim,target:'writer:zhipu:glm-4.7'}),/PROVIDER_BINDING_INVALID/u);
  assert.deepEqual(core.validateProviderTransition({request_id:'provider_request_123',owner_hash:'a'.repeat(64)}),{request_id:'provider_request_123',owner_hash:'a'.repeat(64)});
  assert.equal(core.validateProviderTransition({request_id:'provider_request_123',owner_hash:'a'.repeat(64),status:'outcome_unknown',error_code:'PROVIDER_TIMEOUT'},{finish:true}).status,'outcome_unknown');
  assert.throws(()=>core.validateProviderTransition({request_id:'provider_request_123',owner_hash:'a'.repeat(64),status:'succeeded',error_code:'PROVIDER_TIMEOUT'},{finish:true}),/ATTEMPT_STATE_INVALID/u);
});

test('CloudBase 只接受脱敏 Provider 诊断元数据并绑定错误码',()=>{
  const diagnostics={finish_reason:'length',has_content:true,content_length:4096,has_reasoning_content:false,
    reasoning_content_length:0,prompt_tokens:3485,completion_tokens:4096,reasoning_tokens:null,
    failure_stage:'output_limit',error_code:'PROVIDER_OUTPUT_TRUNCATED',upstream_error_code:'rate_limit_reached',
    retry_after:'17',error_body_truncated:true};
  const value=core.validateProviderTransition({request_id:'provider_request_123',owner_hash:'a'.repeat(64),
    status:'failed',error_code:'PROVIDER_OUTPUT_TRUNCATED',diagnostics},{finish:true});
  assert.deepEqual(value.diagnostics,diagnostics);
  assert.throws(()=>core.validateProviderTransition({...value,error_code:'PROVIDER_CONTENT_MISSING'},{finish:true}),/ATTEMPT_DIAGNOSTICS_INVALID/u);
  assert.throws(()=>core.validateProviderDiagnostics({...diagnostics,prompt:'forbidden'},'PROVIDER_OUTPUT_TRUNCATED'),/ATTEMPT_DIAGNOSTICS_INVALID/u);
  assert.throws(()=>core.validateProviderDiagnostics({...diagnostics,retry_after:'17\r\nset-cookie: secret'},'PROVIDER_OUTPUT_TRUNCATED'),/ATTEMPT_DIAGNOSTICS_INVALID/u);
});

test('CloudBase Provider implementation uses transactions and persists metadata rather than story content',async()=>{
  const source=await readFile(new URL('../experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/index.js',import.meta.url),'utf8');
  assert.match(source,/async function providerClaim/u);assert.match(source,/async function providerMarkSent/u);assert.match(source,/async function providerFinish/u);
  assert.match(source,/db\.runTransaction/u);assert.match(source,/channel:input\.execution_mode==='byok'\?'web_byok':'edgeone_provider_preview'/u);
  assert.match(source,/if\(existing\)return\{claimed:false/u);
  assert.doesNotMatch(source,/(?:candidate|creative_brief|generated_segment|messages|prompt|story)\s*:/u);
  assert.doesNotMatch(source,/console\.(?:log|warn|error)/u);
});

test('logout propagation clears temporary credentials without changing local story stores',async()=>{
  const adapter=await readFile(new URL('../browser-local/tencent-cloudbase-adapter.js',import.meta.url),'utf8');
  const entry=await readFile(new URL('../browser-local/entry.mjs',import.meta.url),'utf8');
  assert.match(adapter,/notifyAuth\('logout'\)/u);assert.match(adapter,/AUTH_INVALID','AUTH_REQUIRED/u);
  assert.match(entry,/credentials\.clear\(\)/u);assert.match(entry,/dramago:auth-ui-synced/u);
  const listener=entry.match(/window\.addEventListener\('dramago:auth-changed'[\s\S]+?\n\}\);/u)?.[0]||'';
  assert.doesNotMatch(listener,/(?:indexedDB|deleteDatabase|clearAll|works\.clear)/u);
});
