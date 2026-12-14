import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile,mkdir,mkdtemp,readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {PUBLIC_ASSETS} from '../experiments/tencent-web-function/server.mjs';

const root=path.resolve(import.meta.dirname,'..'),artifacts=path.join(root,'artifacts');
const icpOptions=process.argv.slice(2).filter(arg=>arg.startsWith('--icp-number='));
const icpNumber=icpOptions[0]?.slice('--icp-number='.length);
if(icpOptions.length>1||(icpOptions.length===1&&!/^\p{Script=Han}ICP备\d{8,12}号-[1-9]\d*$/u.test(icpNumber))){
  throw new Error('INVALID_WEBSITE_ICP_NUMBER');
}
await mkdir(artifacts,{recursive:true});
// Always use a fresh directory: never delete or overwrite prior deployment packages.
const output=await mkdtemp(path.join(artifacts,'tencent-web-function-'));
if(!process.argv.includes('--skip-assets-build'))execFileSync(process.execPath,['experiments/tencent-gate-d-preview/scripts/build.mjs'],{cwd:root,stdio:'inherit'});
await mkdir(path.join(output,'public'),{recursive:true});
await mkdir(path.join(output,'backend'),{recursive:true});
await mkdir(path.join(output,'worker'),{recursive:true});
await mkdir(path.join(output,'licenses'),{recursive:true});
for(const file of ['LICENSE-cloudbase-2.28.6','NOTICE-cloudbase.md'])await copyFile(path.join(root,'vendor',file),path.join(output,'licenses',file));
const mailManifestBytes=await readFile(path.join(root,'vendor/nodemailer-10.5.0.manifest.json'));
if(createHash('sha256').update(mailManifestBytes).digest('hex')!=='d217d257a512d7dab7a6839058500eb7c09abb26930df8ef0b676d34a4d9f4bd')throw new Error('MAIL_VENDOR_MANIFEST_CHANGED');
const mailManifest=JSON.parse(mailManifestBytes);
for(const file of mailManifest.files){
  if(!/^[A-Za-z0-9_./-]+$/u.test(file.path)||file.path.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('MAIL_VENDOR_PATH_INVALID');
  const bytes=await readFile(path.join(root,'vendor/nodemailer-10.5.0',file.path));
  if(bytes.length!==file.bytes||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new Error('MAIL_VENDOR_FILE_CHANGED');
  const target=path.join(output,'backend/vendor/nodemailer-10.5.0',file.path);await mkdir(path.dirname(target),{recursive:true});await writeFile(target,bytes);
}
await copyFile(path.join(root,'vendor/NOTICE-nodemailer-10.5.0.md'),path.join(output,'licenses/NOTICE-nodemailer-10.5.0.md'));
const mailSetup=await readFile(path.join(root,'scripts/configure-feedback-mail.py'));
if(createHash('sha256').update(mailSetup).digest('hex')!=='99626d45e6b70d795e5463d1dbafb552f782d7f19d5fe537616584ba00f34b91')throw new Error('MAIL_SETUP_REVIEWED_SCRIPT_CHANGED');
await mkdir(path.join(output,'operations'),{recursive:true});
await writeFile(path.join(output,'operations/configure-feedback-mail.py'),mailSetup);
for(const asset of PUBLIC_ASSETS){
  const target=path.join(output,'public',asset);await mkdir(path.dirname(target),{recursive:true});
  await copyFile(path.join(root,'experiments/tencent-gate-d-preview/dist',asset),target);
}
const indexPath=path.join(output,'public/index.html');
let index=await readFile(indexPath,'utf8');
if(index.split('providerPreview:true').length!==2)throw new Error('WEB_CONFIG_MARKER_MISSING_OR_AMBIGUOUS');
index=index.replace('providerPreview:true',"providerPreview:true,transportProfile:'web_function'");
if(icpNumber){
  if(index.split('</body>').length!==2)throw new Error('WEB_BODY_END_MISSING_OR_AMBIGUOUS');
  const footer=`  <footer class="site-icp"><a href="https://beian.miit.gov.cn/">${icpNumber}</a></footer>\n`;
  index=index.replace('</body>',`${footer}</body>`);
  const cssPath=path.join(output,'public/workbench.css');
  const css=await readFile(cssPath,'utf8');
  await writeFile(cssPath,`${css}\n.site-icp { padding: 6px 12px; text-align: center; font-size: 12px; line-height: 16px; color: var(--ink-soft); }\n.site-icp a { color: inherit; }\n@media (max-width: 760px) {\n  .site-icp { margin-bottom: calc(64px + env(safe-area-inset-bottom)); }\n}\n`);
}
await writeFile(indexPath,index);
await copyFile(path.join(root,'experiments/tencent-web-function/server.mjs'),path.join(output,'server.mjs'));
await copyFile(path.join(root,'experiments/tencent-web-function/story-images.mjs'),path.join(output,'story-images.mjs'));
await copyFile(path.join(root,'experiments/tencent-web-function/verification-page.mjs'),path.join(output,'verification-page.mjs'));
await copyFile(path.join(root,'experiments/tencent-web-function/safe-custom-transport.mjs'),path.join(output,'safe-custom-transport.mjs'));
await copyFile(path.join(root,'experiments/tencent-web-function/feedback-service.mjs'),path.join(output,'feedback-service.mjs'));
// Keep OAuth, job files and provider adapters on the server. The pricing table is shared with the UI.
for(const name of await readdir(path.join(root,'experiments/tencent-web-function'))){
  if(!/^(?:production-(?:jobs|runtime|references)|kling-account)[a-z0-9-]*\.mjs$/u.test(name))continue;
  const code=await readFile(path.join(root,'experiments/tencent-web-function',name),'utf8');
  await writeFile(path.join(output,name),code.replaceAll('../../browser-local/production-pricing.mjs','./public/browser-local/production-pricing.js'));
}
const feedbackMailer=await readFile(path.join(root,'experiments/tencent-web-function/feedback-mailer.mjs'),'utf8');
await writeFile(path.join(output,'feedback-mailer.mjs'),feedbackMailer.replaceAll('../../vendor/nodemailer-10.5.0/','./backend/vendor/nodemailer-10.5.0/'));
const handler=await readFile(path.join(root,'experiments/tencent-web-function/handler.mjs'),'utf8');
await writeFile(path.join(output,'handler.mjs'),handler.replaceAll('../tencent-gate-d-preview/server/','./backend/').replaceAll('../../worker/','./worker/'));
for(const file of ['gate-d-auth-bridge-core.js','gate-d-auth-bridge.js','gate-d-provider-channel-core.js']){
  const source=await readFile(path.join(root,'experiments/tencent-gate-d-preview/server',file),'utf8');
  await writeFile(path.join(output,'backend',file),source.replaceAll('../../../worker/','../worker/'));
}
for(const file of ['core.mjs','content-mechanisms.mjs','provider-registry.mjs'])await copyFile(path.join(root,'worker',file),path.join(output,'worker',file));
await writeFile(path.join(output,'package.json'),JSON.stringify({name:'dramago-web-function',private:true,type:'module',
  engines:{node:'>=20.19.0'},scripts:{start:'node server.mjs'}},null,2)+'\n');
await copyFile(path.join(root,'experiments/tencent-web-function/.env.example'),path.join(output,'.env.example'));
await copyFile(path.join(root,'experiments/tencent-web-function/scf_bootstrap'),path.join(output,'scf_bootstrap'));
await copyFile(path.join(root,'experiments/tencent-web-function/README.md'),path.join(output,'README.md'));
for(const file of ['server.mjs','handler.mjs','feedback-service.mjs','feedback-mailer.mjs','backend/gate-d-auth-bridge-core.js','backend/gate-d-auth-bridge.js','backend/gate-d-provider-channel-core.js']){
  execFileSync(process.execPath,['--check',path.join(output,file)],{stdio:'pipe'});
}
// Import the packaged modules independently of the checkout to detect stale paths.
execFileSync(process.execPath,['--input-type=module','-e',
  "const {createWebFunctionHandler}=await import('./handler.mjs'); if(createWebFunctionHandler({}).executionMode!=='preview_mock') throw new Error('UNSAFE_PACKAGE_DEFAULT');"],
  {cwd:output,stdio:'pipe'});
const files={};
async function manifest(directory){
  for(const item of await readdir(directory,{withFileTypes:true})){
    const full=path.join(directory,item.name);if(item.isDirectory())await manifest(full);
    else{const bytes=await readFile(full);files[path.relative(output,full).replaceAll('\\','/')]=
      {bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};}
  }
}
await manifest(output);
const result={schema:'dramago-web-function-package-v1',package_dir:output,created_at:new Date().toISOString(),
  deployed:false,default_mode:'preview_mock',browser_byok_enabled:false,supports_public_byok:true,files};
if(icpNumber)result.website_icp_number=icpNumber;
await writeFile(`${output}.manifest.json`,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({ok:true,package_dir:output,manifest:`${output}.manifest.json`,file_count:Object.keys(files).length}));
