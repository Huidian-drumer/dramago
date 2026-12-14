import test from 'node:test';
import assert from 'node:assert/strict';
import {renderVerificationPage} from '../experiments/tencent-web-function/verification-page.mjs';

test('verification key form preserves explicit scope without rendering credentials', () => {
  const html = renderVerificationPage({phase:'key',api_key:'synthetic-secret-must-stay-out'});
  assert.match(html,/type="password"/u);
  assert.match(html,/method="post" action="\/__workbench\/arm"/u);
  assert.match(html,/最多发出 <strong>6 次 DeepSeek 请求/u);
  assert.match(html,/name="consent" value="six"/u);
  assert.doesNotMatch(html,/synthetic-secret-must-stay-out|<script/u);
});

test('verification results do not label incomplete or blocked work as successful', () => {
  const html = renderVerificationPage({phase:'complete',calls:4,operations:[
    {name:'扩写',state:'passed'},{name:'改写',state:'blocked'},{name:'续写',state:'skipped'}
  ]});
  assert.match(html,/verification-status" data-tone="warning"/u);
  assert.match(html,/本次已发出 4 \/ 6 次/u);
  assert.match(html,/内容检查发现待处理项/u);
  assert.match(html,/本次未执行/u);
  assert.doesNotMatch(html,/http-equiv="refresh"/u);
});

test('verification template escapes data and restricts form destinations', () => {
  const html = renderVerificationPage({phase:'running',calls:1,refreshSeconds:3,
    operations:[{name:'<img src=x>',state:'pending',code:'<script>'}]});
  assert.match(html,/&lt;img src=x&gt;/u);
  assert.doesNotMatch(html,/<img|<script/u);
  assert.match(html,/http-equiv="refresh" content="3"/u);
  for (const action of ['//other.example/arm','https://other.example/arm','/../arm']) {
    assert.throws(()=>renderVerificationPage({phase:'key',action}),/LOCAL_PATH/u);
  }
});

test('expired verification provides a next step with no active key form', () => {
  const html = renderVerificationPage({phase:'expired',calls:0});
  assert.match(html,/请联系负责验收的人员/u);
  assert.doesNotMatch(html,/<form|type="password"/u);
  assert.throws(()=>renderVerificationPage({calls:7}),/STATE_INVALID/u);
});
