import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';

// Local engineering checks only: no deployment, secret discovery, installation
// or real model requests. Run directly with Node to avoid pnpm auto-install.
const root=path.resolve(import.meta.dirname,'..');
const directory=path.join(root,'reports/tencent-v14/launch-checks',new Date().toISOString().replace(/[:.]/gu,'-'));
await mkdir(directory,{recursive:true});
const tests=(await readdir(path.join(root,'test'))).filter(file=>file.endsWith('.test.mjs')).sort().map(file=>`test/${file}`);
const checks=[
  ['build',['scripts/build.mjs']],
  ['unit',['--test',...tests]],
  ['artifact',['scripts/validate-artifact.mjs']],
  ['database',['audit/validate-migrations.mjs']],
  ['docs',['scripts/validate-docs.mjs']],
  ['claims',['scripts/validate-public-claims.mjs']],
  ['links',['scripts/validate-repository-links.mjs']],
  ['tencent-build',['experiments/tencent-gate-d-preview/scripts/build.mjs']],
  ['cloudbase-package',['experiments/tencent-gate-d-preview/scripts/package-cloudbase-function.mjs']],
  ['web-function-package',['scripts/package-tencent-web-function.mjs','--skip-assets-build']]
];
if(process.argv.includes('--browser')){
  // QA fixtures and test-login are restricted to the isolated local server.
  const origin=new URL(process.env.DRAMAGO_BROWSER_ORIGIN||'http://127.0.0.1:8791');
  if(!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))throw new Error('BROWSER_QA_REQUIRES_LOOPBACK_ORIGIN');
  checks.push(['browser-build',['scripts/build-browser-local.mjs','--qa']],
    ['browser',['scripts/qa-browser-local-real.mjs']],['local-auth',['scripts/qa-edge-local.mjs']]);
}
const report={schema:'dramago-tencent-engineering-checks-v1',started_at:new Date().toISOString(),
  real_provider_calls:0,deployed:false,release_readiness:'NOT_ASSESSED',checks:[],source_sha256:{}};
for(const file of ['worker/core.mjs','worker/provider-registry.mjs','web/app.js','browser-local/entry.mjs','browser-local/service.mjs',
  'browser-local/proxy.mjs','browser-local/tencent-cloudbase-adapter.js','scripts/qa-browser-local-real.mjs','experiments/tencent-gate-d-preview/server/gate-d-auth-bridge.js',
  'experiments/tencent-gate-d-preview/server/gate-d-auth-bridge-core.js',
  'experiments/tencent-web-function/handler.mjs','experiments/tencent-web-function/server.mjs',
  'experiments/tencent-gate-d-preview/server/gate-d-provider-channel-core.js',
  'experiments/tencent-gate-d-preview/cloudbase-functions/gate-d-preview-control/core.js']){
  report.source_sha256[file]=createHash('sha256').update(await readFile(path.join(root,file))).digest('hex');
}
for(const [name,args]of checks){
  const started=Date.now();
  const result=await new Promise(resolve=>{
    let output='';
    const child=spawn(process.execPath,args,{cwd:root,windowsHide:true,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',data=>{output+=data;});child.stderr.on('data',data=>{output+=data;});
    child.once('error',()=>resolve({code:1,output:'CHECK_PROCESS_START_FAILED'}));
    child.once('close',code=>resolve({code:code??1,output}));
  });
  await writeFile(path.join(directory,`${name}.log`),result.output);
  report.checks.push({name,exit_code:result.code,passed:result.code===0,duration_ms:Date.now()-started});
  report.engineering_pass=report.checks.every(check=>check.passed);
  report.completed=report.checks.length===checks.length;
  await writeFile(path.join(directory,'results.json'),JSON.stringify(report,null,2)+'\n');
  console.log(`${name}: ${result.code===0?'PASS':'FAIL'} (${Date.now()-started} ms)`);
  if(result.code!==0){console.error(result.output.slice(-5000));process.exitCode=1;break;}
}
console.log(`Evidence: ${directory}`);
console.log('Engineering checks do not certify privacy, real-model quality, 180-second execution or production readiness.');
