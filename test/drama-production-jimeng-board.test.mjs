import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { boardRequest } from '../experiments/drama-production/jimeng-board.mjs';
import { jimeng } from '../experiments/drama-production/jimeng.mjs';

const source='原有台词，不用于生成。\n不公开的结尾。';
const board={schema:'dramago-production-board-v1',id:'wrk_f45',title:'不传出的标题',
  source_version_id:'ver_123',source_hash:createHash('sha256').update(source).digest('hex'),source_text:source,
  revision:1,sample:null,shots:[{id:'H01',source:'原有台词，不用于生成。',visual:'母亲：你几点的车？'},
    {id:'H02',source:'不公开的结尾。',visual:'女儿的后续只留在工程里。'}]};

test('export from workbench -> selected edited shot -> dry official request; full script stays out', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'dramago-board-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const input=path.join(dir,'制作单.json'),destination=path.join(dir,'样片.json'),image=path.join(dir,'参考.png');
  await writeFile(input,JSON.stringify(board));await writeFile(image,'fixture');
  const tool=fileURLToPath(new URL('../experiments/drama-production/jimeng-board.mjs',import.meta.url));
  const args=[tool,input,destination,'--shots','H01','--duration','5','--image',image];
  execFileSync(process.execPath,args);execFileSync(process.execPath,args);
  const json=await readFile(destination,'utf8'),request=JSON.parse(json);
  assert.doesNotMatch(json,/原有台词|不公开|后续|不传出的标题/);
  assert.match(request.prompt,/母亲：你几点的车/);
  assert.match(request.prompt,/@图片1/);
  assert.deepEqual(request.storyboard.shotIds,['H01']);
  assert.deepEqual(request.images,['参考.png']);
  assert.equal((await jimeng('prepare',destination,dir,{run:()=>assert.fail('paid call')})).state,'prepared');
  const updated=await boardRequest({...board,revision:2},['H01'],5,[image],destination);
  assert.notEqual(updated.id,request.id);
});

test('rejects unapproved, changed sources, missing IDs, duplicates and reordered selections',async()=>{
  const convert=(b,ids)=>boardRequest(b,ids,12,[],'request.json');
  await assert.rejects(convert({...board,approved:false},['H01']),/尚未确认/);
  await assert.rejects(convert({...board,source_text:'另一个原稿'},['H01']),/指纹/);
  for(const ids of [['H01','H01'],['H03'],['H02','H01']]) await assert.rejects(convert(board,ids));
  const edited=structuredClone(board);edited.shots[0].visual='新修改台词';
  assert.notEqual((await convert(board,['H01'])).id,(await convert(edited,['H01'])).id);
});
