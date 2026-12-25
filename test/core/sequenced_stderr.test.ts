import assert from 'node:assert/strict';
import test from 'node:test';
import { writeSequencedDebugLog } from '../../src/core/sequenced_stderr.js';

test('always-on bridge diagnostics retain operational fields and hide message text, identifiers and raw errors', t => {
  const previous = process.env.CODEXBRIDGE_DEBUG_WEIXIN;
  delete process.env.CODEXBRIDGE_DEBUG_WEIXIN;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEXBRIDGE_DEBUG_WEIXIN;
    else process.env.CODEXBRIDGE_DEBUG_WEIXIN = previous;
  });
  let log = '';
  t.mock.method(process.stderr, 'write', line => { log += line; return true; });
  const data = { textPreview: 'private message', scopeId:'private-peer', error:'timed out secret-detail',
    messages:[{text:'private nested'}], durationMs: 42, messageCount: 2, messageId:'9007199254740997', outputState:'complete' };
  writeSequencedDebugLog('weixin-runtime','delivery',data,{envVar:null});
  assert.doesNotMatch(log,/private|secret-detail/);
  assert.match(log,/"errorKind":"timeout"/);
  assert.match(log,/"durationMs":42/);
  assert.match(log,/"messageCount":2/);
  assert.match(log,/9007199254740997/);
  process.env.CODEXBRIDGE_DEBUG_WEIXIN='1';
  writeSequencedDebugLog('bridge-coordinator','diagnose',data,{envVar:null});
  assert.match(log,/private message/);
  writeSequencedDebugLog('weixin-debug', 'send_text', {
    content: '打开 https://auth.openai.com/codex/device，在官方页面输入 TEST-CODE。',
    messages: [{text: 'Open https://auth.openai.com/codex/device and enter TEST-CODE'}],
  });
  assert.doesNotMatch(log, /TEST-CODE/);
});

test('voice confirmations and audio echoes stay out of opt-in debug logs', t => {
  const before = process.env.CODEXBRIDGE_DEBUG_WEIXIN;
  process.env.CODEXBRIDGE_DEBUG_WEIXIN = '1';
  t.after(() => {
    if (before == null) delete process.env.CODEXBRIDGE_DEBUG_WEIXIN;
    else process.env.CODEXBRIDGE_DEBUG_WEIXIN = before;
  });
  let log = '';
  t.mock.method(process.stderr, 'write', line => { log += line; return true; });
  writeSequencedDebugLog('weixin-runtime', 'voice', {
    textPreview: 'send /vc -ok abcd1234', confirmation:'/语音 confirm abcd1234', audio:'failed data:audio/wav;base64,secret',
  });
  assert.match(log, /\[voice\]/);
  assert.doesNotMatch(log, /abcd1234|secret|data:audio/);
});
