import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { jimeng, parseReport } from '../experiments/drama-production/jimeng.mjs';

async function setup(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dramago-jimeng-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'scene.json');
  const request = { id: 'h05-h06', prompt: '母女在面馆中对话。', duration: 12, images: ['ref.jpg'] };
  await writeFile(path.join(dir, 'ref.jpg'), 'reference-bytes');
  await writeFile(file, JSON.stringify(request));
  return { dir, file, request, call: (action, options) => jimeng(action, file, dir, options) };
}

test('free review binds image bytes and text; changed input or missing confirmation cannot launch a job', async t => {
  const { call, dir } = await setup(t);
  const run = () => assert.fail('unexpected paid call');
  assert.equal((await call('prepare', { run })).state, 'prepared');
  await assert.rejects(call('submit', { run }), /CONFIRMATION/);
  await writeFile(path.join(dir, 'ref.jpg'), 'changed');
  await assert.rejects(call('submit', { confirmed: true, run }), /PREPARE_CURRENT_INPUT/);
});

test('double click submits once; queries and downloads target that saved receipt after restart', async t => {
  const { call, dir } = await setup(t);
  await call('prepare');
  let count = 0;
  const run = async args => {
    count++;
    assert.equal(args[0], 'multimodal2video');
    assert.equal(args[1], '--image');
    assert.equal(await readFile(args[2], 'utf8'), 'reference-bytes');
    assert.ok(args.includes('--poll=0'));
    return { submit_id: 'abc123', gen_status: 'querying' };
  };
  const options = { confirmed: true, run };
  await Promise.allSettled([call('submit', options), call('submit', options)]);
  assert.equal(count, 1);
  assert.equal((await call('submit', options)).taskId, 'abc123');
  assert.equal(count, 1);
  await rm(path.join(dir, 'ref.jpg'));
  for (const action of ['status', 'download']) {
    const result = await call(action, { run: async args => {
      assert.equal(args[0], 'query_result');
      assert.equal(args[1], '--submit_id=abc123');
      if (action === 'download') {
        assert.match(args[2], /^--download_dir=/);
        await writeFile(path.join(args[2].slice('--download_dir='.length), 'test.mp4'), 'test-video');
      }
      return { submit_id: 'abc123', gen_status: 'success' };
    } });
    assert.equal(result.state, 'succeeded');
    assert.equal(result.taskId, 'abc123');
  }
});

test('parses bounded fields from official CLI streams without exposing URLs, tokens, or progress logs', () => {
  assert.deepEqual(parseReport('starting\n{"submit_id":"task_1","gen_status":"querying","video_url":"https://invalid/secret"}\nend'), {
    submit_id: 'task_1', gen_status: 'querying'
  });
  assert.deepEqual(parseReport('', 'submit_id=task_1\ngen_status=success'), {
    submit_id: 'task_1', gen_status: 'success'
  });
  assert.equal(parseReport('{"prompt":"submit_id=not_a_real_receipt"}').submit_id, undefined);
});

test('a lost provider response or unsuccessful query never creates a second paid job', async t => {
  const { call } = await setup(t);
  await call('prepare');
  let calls = 0;
  const options = { confirmed: true, run: async () => { calls++; throw new Error('lost reply'); } };
  assert.equal((await call('submit', options)).state, 'submission_unknown');
  assert.equal((await call('submit', options)).state, 'submission_unknown');
  assert.equal((await call('status', options)).state, 'submission_unknown');
  assert.equal(calls, 1);
});
