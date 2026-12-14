import test from 'node:test';
import assert from 'node:assert/strict';
import { makeSamplePlan, toSrt } from '../experiments/drama-production/sample-plan.mjs';

const project = {
  id: 'no-scallion', title: '不放葱', characters: [{ id: 'M', name: '母亲' }, { id: 'D', name: '女儿' }],
  shots: [
    { id: 'H5', beat_id: 'B5', in_ms: 18500, out_ms: 23500, framing: '近景', visual: '母亲问话', sound: '问话', dialogue_ids: ['d4'] },
    { id: 'H6', beat_id: 'B6', in_ms: 23500, out_ms: 30000, framing: '双人', visual: '两人坐下', sound: '喝汤', dialogue_ids: ['d5'] },
  ],
  dialogue: [
    { id: 'd4', beat_id: 'B5', character_id: 'M', in_ms: 19200, out_ms: 21700, text: '吃完赶几点的车？' },
    { id: 'd5', beat_id: 'B6', character_id: 'D', in_ms: 23900, out_ms: 27500, text: '刚下车，妈。你慢慢吃。' },
  ],
};
const refs = [{ shot: 'H5', image: 'mother.png' }, { shot: 'H6', image: 'two-shot.png' }];

test('two shots preserve lines and source identity and rebase subtitles to the sample', () => {
  const { request, edit, subtitles } = makeSamplePlan(project, refs);
  assert.equal(request.duration, 12);
  assert.equal(edit.edit_duration_ms, 11500);
  assert.deepEqual(request.images, ['mother.png', 'two-shot.png']);
  assert.equal(edit.timeline[0].cues[0].speaker, '母亲');
  assert.equal(edit.timeline[1].cues[0].speaker, '女儿');
  assert.match(request.prompt, /女儿：“刚下车，妈。你慢慢吃。”/);
  assert.equal(toSrt(subtitles), '1\n00:00:00,700 --> 00:00:03,200\n吃完赶几点的车？\n\n2\n00:00:05,400 --> 00:00:09,000\n刚下车，妈。你慢慢吃。\n');
  assert.equal(makeSamplePlan(project, [refs[1]]).subtitles[0].in_ms, 400);
});

test('invalid selection, timing and references stop before generating a request', () => {
  assert.throws(() => makeSamplePlan(project, [refs[1], refs[0]]), /顺序/);
  assert.throws(() => makeSamplePlan(project, [refs[0], refs[0]]), /顺序/);
  assert.throws(() => makeSamplePlan(project, [{ shot: 'unknown', image: 'a.png' }]), /未找到镜头/);
  assert.throws(() => makeSamplePlan({ ...project, characters: [] }, refs), /未找到角色/);
  const mistimed = structuredClone(project);
  mistimed.dialogue[1].out_ms = 34000;
  assert.throws(() => makeSamplePlan(mistimed, refs), /台词与镜头时段不符/);
});
