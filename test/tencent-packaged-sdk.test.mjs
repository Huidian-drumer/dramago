import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {chromium} from 'playwright-core';
import {createWebFunctionServer} from '../experiments/tencent-web-function/server.mjs';

const root=path.resolve(fileURLToPath(new URL('../',import.meta.url)));
const publicDirectory=process.env.DRAMAGO_TEST_WEB_PACKAGE
  ?path.resolve(process.env.DRAMAGO_TEST_WEB_PACKAGE,'public')
  :path.join(root,'experiments/tencent-gate-d-preview/dist');
const chrome=[process.env.CHROME_PATH,process.env.DRAMAGO_TEST_CHROME,'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean).find(existsSync);
const sdkSha256='76818f2747d79f4c2b694c201507bb3a9a90ac170592ce94545791dff98756e4';

test('the packaged official SDK and signed-out entry load under the production CSP without eval or external requests',{
  skip:!chrome||!existsSync(path.join(publicDirectory,'index.html')),timeout:30000
},async t=>{
  const apiCalls=[],external=[],errors=[],consoleErrors=[],localScripts=[];
  const handler={handle:async request=>{apiCalls.push(new URL(request.url).pathname);return Response.json({ok:false,error:'AUTH_REQUIRED'},{status:401,headers:{'cache-control':'no-store'}});}};
  const server=createWebFunctionServer({env:{DRAMAGO_PUBLIC_ORIGIN:'https://dramago.cc'},handler,publicDirectory});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const origin=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({executablePath:chrome,headless:true});
  t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const context=await browser.newContext({viewport:{width:1366,height:960}});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin===origin){if(route.request().resourceType()==='script')localScripts.push(url.pathname);return route.continue();}
    external.push({origin:url.origin,path:url.pathname,method:route.request().method(),type:route.request().resourceType()});return route.abort();
  });
  // Observe the real page policy; do not replace the SDK, adapter or entry code.
  await context.addInitScript(()=>{
    window.packagedCspViolations=[];
    window.addEventListener('securitypolicyviolation',event=>{
      let blocked=event.blockedURI;try{blocked=new URL(blocked).origin;}catch{/* Keep constant values such as eval/inline. */}
      window.packagedCspViolations.push({directive:event.effectiveDirective,blocked,disposition:event.disposition});
    });
  });
  const page=await context.newPage();page.setDefaultTimeout(10000);
  page.on('pageerror',error=>errors.push(error.message));page.on('console',message=>{if(message.type()==='error')consoleErrors.push(message.text());});
  const sdkResponse=page.waitForResponse(response=>response.url()===origin+'/cloudbase.full.2.28.6.js');
  const document=await page.goto(origin);assert.equal(document.status(),200);
  const csp=document.headers()['content-security-policy'];
  assert.match(csp,/default-src 'none'/u);assert.match(csp,/script-src 'self' 'wasm-unsafe-eval' 'sha256-[A-Za-z0-9+/]+=*'/u);
  assert.ok(!csp.split(';').find(rule=>rule.trim().startsWith('script-src')).includes("'unsafe-eval'"));
  assert.ok(!csp.split(';').find(rule=>rule.trim().startsWith('script-src')).includes("'unsafe-inline'"));
  assert.equal(createHash('sha256').update(await(await sdkResponse).body()).digest('hex'),sdkSha256);
  await page.waitForSelector('#ideaInput');
  const initial=await page.evaluate(()=>({sdk:typeof window.cloudbase?.init,adapter:typeof window.DramaGoCloudAdapter?.http,
    authenticated:window.DramaGoBrowser?.accountState().authenticated,secure:isSecureContext,
    source:document.querySelector('script[src*="cloudbase.full"]')?.getAttribute('src'),violations:window.packagedCspViolations}));
  assert.equal(initial.sdk,'function');assert.equal(initial.adapter,'function');assert.equal(initial.authenticated,false);assert.equal(initial.secure,true);
  assert.equal(initial.source,'/cloudbase.full.2.28.6.js');
  assert.ok(localScripts.includes('/cloudbase.full.2.28.6.js'));assert.ok(localScripts.includes('/tencent-cloudbase-adapter.js'));assert.ok(localScripts.includes('/browser-local/entry.js'));
  await page.locator('[data-action="open-settings"]:visible').first().click();
  await page.getByRole('button',{name:'登录并打开私人作品',exact:true}).click();
  await page.getByLabel('邮箱',{exact:true}).waitFor({state:'visible'});
  await page.getByLabel('邮箱',{exact:true}).fill('csp-only@example.test');
  assert.equal(await page.getByRole('button',{name:'发送验证码',exact:true}).isEnabled(),true);
  assert.equal(await page.locator('.auth-modal button:enabled').filter({hasText:/^验证并登录$/u}).count(),0);
  assert.equal(await page.getByRole('dialog').getByRole('heading',{name:'邮箱验证码登录',exact:true}).isVisible(),true);
  const violations=await page.evaluate(()=>window.packagedCspViolations);
  t.diagnostic(JSON.stringify({login_form_accessible:true,violations,page_errors:errors,console_errors:consoleErrors,external_requests:external,local_api_routes:apiCalls}));
  assert.deepEqual(violations,[]);
  assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors,[]);assert.deepEqual(external,[]);
  assert.equal(apiCalls.some(route=>route==='/api/authorize'||route==='/api/provider'),false);
  // DevTools evaluation may bypass string-eval policy. Run this deliberate
  // negative probe as an ordinary same-origin script after the untouched SDK,
  // adapter, entry and login dialog have passed their normal-policy checks.
  await context.route(origin+'/csp-probe.js',route=>route.fulfill({status:200,contentType:'text/javascript',body:`
    try { globalThis.eval('globalThis.__packagedStringEvalRan = true');
      window.packagedEvalProbe={blocked:false,executed:globalThis.__packagedStringEvalRan===true};
    } catch(error) { window.packagedEvalProbe={blocked:error.name==='EvalError',executed:globalThis.__packagedStringEvalRan===true}; }
  `}));
  await page.evaluate(()=>{const probe=document.createElement('script');probe.src='/csp-probe.js';document.head.append(probe);});
  await page.waitForFunction(()=>!!window.packagedEvalProbe);
  const evaluation=await page.evaluate(()=>window.packagedEvalProbe);
  assert.deepEqual(evaluation,{blocked:true,executed:false},'allowing the SDK Wasm helper must not enable JavaScript string eval');
  await page.waitForFunction(()=>window.packagedCspViolations.some(item=>item.blocked==='eval'));
  const negative=await page.evaluate(()=>window.packagedCspViolations);
  assert.ok(negative.every(item=>item.directive==='script-src'&&item.blocked==='eval'),'only the deliberate blocked string-eval probe may create a policy event');
  t.diagnostic('Official CloudBase SDK SHA-256 verified; actual packaged adapter/entry and email dialog loaded with the served CSP. OTP sends and model requests: 0.');
});
