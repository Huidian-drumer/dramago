import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

test('feedback runtime is self-contained in the release and server mail code is never public',async()=>{
  const root=path.resolve(import.meta.dirname,'..');
  const result=spawnSync(process.execPath,['scripts/package-tencent-web-function.mjs','--skip-assets-build','--icp-number=辽ICP备2026026971号-1'],{cwd:root,encoding:'utf8',timeout:30_000});
  assert.equal(result.status,0,'Feedback-ready package must load without checkout-only modules: '+result.stderr.slice(0,800));
  const built=JSON.parse(result.stdout.trim().split('\n').at(-1));
  const manifest=JSON.parse(await readFile(built.manifest,'utf8'));
  for(const name of ['feedback-service.mjs','feedback-mailer.mjs','backend/vendor/nodemailer-10.5.0/dist/esm/nodemailer.js','backend/vendor/nodemailer-10.5.0/LICENSE','operations/configure-feedback-mail.py'])assert.ok(manifest.files[name],name);
  const mailer=await readFile(path.join(built.package_dir,'feedback-mailer.mjs'),'utf8');
  assert.ok(mailer.includes('./backend/vendor/nodemailer-10.5.0/dist/esm/nodemailer.js'));
  assert.ok(!mailer.includes('../../vendor/'));
  const {createWebFunctionServer}=await import(pathToFileURL(path.join(built.package_dir,'server.mjs')).href);
  const server=createWebFunctionServer({env:{DRAMAGO_PUBLIC_ORIGIN:'https://dramago.cc'}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    for(const privatePath of ['/feedback-service.mjs','/feedback-mailer.mjs','/backend/vendor/nodemailer-10.5.0/dist/esm/nodemailer.js'])assert.equal((await fetch(`http://127.0.0.1:${server.address().port}${privatePath}`)).status,404,privatePath);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
