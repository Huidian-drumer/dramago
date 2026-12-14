import test from 'node:test';
import assert from 'node:assert/strict';
import {SCREENPLAY_BREAKDOWN,productionShots,validProductionBoard} from '../browser-local/domain.mjs';

test('scene headers and beat actions stay attached to spoken lines and silent beats in source order',()=>{
  const lines=['《夜面馆》','单集微短剧 · 母女','[S01] 面馆门外　外　夜',
    '[B01] 女儿弯腰。','[D01] 女儿：一碗面，不放葱。','[B02] 母亲推门。','[D02] 母亲：只剩我这碗了。',
    '[S02] 面馆柜台　内　夜','[B03] 女儿拿出空碗。','[D03] 女儿：那就拿两个碗。',
    '[B04] 母亲把面分开。','[B05] 她望向箱子。','[D04] 母亲：吃完赶几点的车？',
    '[B06] 两人在柜台边坐下。','[D05] 女儿：刚下车，妈。你慢慢吃。'];
  const shots=productionShots(lines.join('\r\n'));
  assert.equal(shots.length,6);assert.equal(shots.join('\n'),lines.join('\n'));
  assert.match(shots[2],/^\[S02\].*\n\[B03\].*\n\[D03\]/u);
  assert.equal(shots[3],lines[10]);assert.ok(shots[5].endsWith(lines.at(-1)));
});

test('natural Chinese scene headings, dialogue-only exchanges, off-screen speech and wrapped speaker cues',()=>{
  const lines=['第一场　公交站','小林把票放回口袋。','母亲（画外）：','“你等的是哪班？”',
    '小林','“刚走的那班。”','第二场　桥上','雨停了。','旁白：天亮了。'];
  const shots=productionShots(lines.join('\n'));
  assert.deepEqual(shots,[lines.slice(0,4).join('\n'),lines.slice(4,6).join('\n'),lines.slice(6).join('\n')]);
  assert.deepEqual(productionShots('甲：行。\n乙：走吧。'),['甲：行。','乙：走吧。']);
  assert.deepEqual(productionShots('  \n  '),[]);
});

test('saved line boards keep their old indices, edits and sample approvals; new revisions retain screenplay mapping',()=>{
  const content='[S01] 室内\n[B01] 她坐下。\n[D01] 母亲：坐。\n[B02] 女儿走近。';
  const original=content.split('\n');
  const old={revision:4,approved:true,shots:['修改1','修改2','修改3','修改4'],sample:{name:'昔日.mp4',digest:'a'.repeat(64),seconds:5}};
  assert.deepEqual(productionShots(content,old),original);
  assert.equal(validProductionBoard(old,{content}),true);
  const board={...old,breakdown:SCREENPLAY_BREAKDOWN,shots:['修改1','修改2']};
  assert.equal(validProductionBoard(board,{content}),true);
  assert.equal(validProductionBoard({...board,breakdown:'made-up'},{content}),false);
  assert.equal(validProductionBoard({...board,shots:old.shots},{content}),false);
  const long=Array.from({length:330},(_,i)=>'【B'+i+'】镜头动作'+i).join('\n');
  assert.equal(productionShots(long).length,80);assert.equal(productionShots(long).join('\n'),long);
  assert.equal(productionShots(long,old).length,66);
});
