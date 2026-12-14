import test from 'node:test';
import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {crc32,deflateRawSync} from 'node:zlib';
import {chromium} from 'playwright-core';
import {createWebFunctionServer} from '../experiments/tencent-web-function/server.mjs';

const publicDirectory=path.join(process.env.DRAMAGO_TEST_WEB_PACKAGE||'experiments/tencent-gate-d-preview/dist',process.env.DRAMAGO_TEST_WEB_PACKAGE?'public':'');
const chrome=[process.env.CHROME_PATH,'C:/Program Files/Google/Chrome/Application/chrome.exe','/usr/bin/chromium','/usr/bin/google-chrome'].filter(Boolean).find(existsSync);

function wordFixture(){
  const name=Buffer.from('word/document.xml');
  const xml=Buffer.from('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>母亲：只剩我这碗了。</w:t></w:r></w:p><w:p><w:r><w:t>女儿：那就拿两个碗。</w:t></w:r></w:p></w:body></w:document>');
  const packed=deflateRawSync(xml),local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50);central.writeUInt32LE(0x02014b50);end.writeUInt32LE(0x06054b50);
  for(const [entry,base] of [[local,0],[central,2]]){
    entry.writeUInt16LE(20,4+base);entry.writeUInt16LE(8,8+base);entry.writeUInt32LE(crc32(xml),14+base);
    entry.writeUInt32LE(packed.length,18+base);entry.writeUInt32LE(xml.length,22+base);entry.writeUInt16LE(name.length,26+base);
  }
  end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+name.length+packed.length,16);
  return Buffer.concat([local,name,packed,central,name,end]);
}

test('private script import, source-bound storyboard editing and sample review in packaged mobile workbench',{
  skip:!chrome||!existsSync(path.join(publicDirectory,'workbench.js')),timeout:60000
},async t=>{
  const errors=[],remote=[],server=createWebFunctionServer({env:{DRAMAGO_PUBLIC_ORIGIN:'https://dramago.cc'},publicDirectory,
    handler:{handle:async()=>Response.json({error:'UNEXPECTED_REMOTE_CALL'},{status:400})}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+server.address().port;
  const browser=await chromium.launch({executablePath:chrome,headless:true});
  t.after(async()=>{await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const context=await browser.newContext({viewport:{width:390,height:844},locale:'zh-CN'});
  // Replace only the identity provider, keeping the production entry, IndexedDB,
  // workbench, CSP and feature controls real. No OTP or model request is sent.
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin!==origin&&url.protocol!=='blob:'){remote.push(url.origin);return route.abort();}
    if(url.pathname==='/tencent-cloudbase-adapter.js')return route.fulfill({contentType:'text/javascript',body:
      "window.DramaGoCloudAdapter={http:async path=>{if(path!=='/auth/session')throw Error('unexpected cloud action');return {authenticated:true,subject_hash:(sessionStorage.testOwner||'a').repeat(64)}}};"});
    return route.continue();
  });
  const page=await context.newPage();page.setDefaultTimeout(6000);page.on('pageerror',e=>errors.push(e.message));
  await page.goto(origin);await page.getByRole('button',{name:'导入剧本做短剧'}).click();
  await page.locator('#productionDocument').setInputFiles({name:'试读.txt',mimeType:'text/plain',buffer:Buffer.from('第一场\n母亲：回来了。')});
  await page.waitForFunction(()=>document.querySelector('#productionText')?.value.includes('回来了'));
  await page.locator('#productionTitle').fill('');
  await page.locator('#productionDocument').setInputFiles({name:'两碗面.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:wordFixture()});
  await page.waitForFunction(()=>document.querySelector('#productionText')?.value.includes('那就拿两个碗'));
  assert.equal(await page.locator('#productionTitle').inputValue(),'两碗面');
  await page.getByText('保存原稿并整理分镜',{exact:true}).click();
  const shots=page.locator('[data-production-shot]');
  await shots.first().waitFor();assert.equal(await shots.count(),2);
  assert.equal(await page.locator('#productionSample').isDisabled(),true);
  await shots.nth(1).fill('女儿压低声音：那就拿两个碗。');
  await page.getByRole('button',{name:'确认分镜',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('#productionSample').disabled);
  assert.equal(await page.getByRole('button',{name:'确认这段样片'}).isDisabled(),true);
  const downloaded=page.waitForEvent('download');await page.getByRole('button',{name:'下载制作单'}).click();
  const downloadedPath=await(await downloaded).path();const board=JSON.parse(await readFile(downloadedPath,'utf8'));
  assert.equal(board.shots[1].source,'女儿：那就拿两个碗。');assert.match(board.shots[1].visual,/压低声音/);
  assert.equal(board.source_version_id.startsWith('ver_'),true);
  assert.equal(board.approved,true);
  const conflict=await page.evaluate(async board=>{
    try {
      await window.DramaGoBrowser.request('/api/local/production/board',{method:'POST',body:JSON.stringify({
        work_id:board.id,version_id:board.source_version_id,revision:0,approved:false,shots:board.shots.map(s=>s.visual)})});
      return null;
    } catch(error){return error.code;}
  },board);
  assert.equal(conflict,'PRODUCTION_CONFLICT');
  await page.getByText('导出即梦样片任务',{exact:true}).click();
  await page.locator('#productionTaskShot').selectOption('1');
  await page.locator('#productionTaskDuration').fill('7');
  const taskDownload=page.waitForEvent('download');await page.getByRole('button',{name:'下载样片任务'}).click();
  const task=JSON.parse(await readFile(await(await taskDownload).path(),'utf8'));
  assert.match(task.prompt,/女儿压低声音/);assert.equal(task.duration,7);assert.deepEqual(task.images,[]);
  if(process.env.DRAMAGO_TEST_SAMPLE){
    await page.locator('#productionSample').setInputFiles(process.env.DRAMAGO_TEST_SAMPLE);
    await page.locator('video').evaluate(el=>{el.muted=true;return el.play();});
    await page.getByRole('button',{name:'确认这段样片'}).click();
    await page.waitForFunction(()=>document.querySelector('#productionSampleStatus').textContent==='已确认');
  }
  await page.reload();await page.getByRole('button',{name:'用这版制作短剧'}).click();
  assert.match(await shots.nth(1).inputValue(),/压低声音/);assert.equal(await page.locator('#productionBoardStatus').innerText(),'已确认');
  await shots.first().fill('母亲看了一眼门口。');await page.getByRole('button',{name:'保存草稿'}).click();
  await page.waitForFunction(()=>document.querySelector('#productionBoardStatus').textContent==='待确认');
  const inspected=await page.evaluate(async()=>{const backup=await import('/browser-local/backup.js');const text=await backup.exportBackup();return(await backup.inspectBackup(text)).data.payload.works;});
  assert.equal(inspected.length,1);assert.equal(Object.values(inspected[0].production_boards)[0].sample,null);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth),false);
  await page.evaluate(()=>{sessionStorage.testOwner='b';});await page.reload();
  assert.equal(await page.getByText('女儿压低声音：那就拿两个碗。',{exact:true}).count(),0);
  assert.deepEqual(await page.evaluate(async()=>(await window.DramaGoBrowser.request('/api/local/works')).works),[]);
  assert.deepEqual(errors,[]);assert.deepEqual(remote,[]);
});
