import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { createCodexBridgeRuntime } from '../../src/runtime/bootstrap.js';
import { WeixinBridgeRuntime } from '../../src/runtime/weixin_bridge_runtime.js';
import { CodexAppClient } from '../../src/providers/codex/app_client.js';
import { OpenAINativeProviderPlugin } from '../../src/providers/openai_native/plugin.js';
import { WeixinCloudSessions } from '../../src/core/weixin_cloud_sessions.js';
import type { InboundTextEvent } from '../../src/types/platform.js';

async function until(check: () => boolean) {
  for (let n = 0; n < 500; ++n) {
    if (check()) return;
    await delay(5);
  }
  assert.fail('Expected event did not arrive');
}

function fixture(t: TestContext, locale = 'zh-CN') {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'weixin-control-'));
  const client = new CodexAppClient({ codexCliBin: 'fixture', turnPollSleep: () => delay(5) });
  client.connected = true;
  client.isTransportConnected = () => client.connected;
  client.start = async () => { assert.ok(client.connected, 'control must not reconnect'); };
  const sent: {externalScopeId: string; content: string; replyKey?: string; part?: string}[] = [];
  const rpc: any[] = [];
  const turns = (method: string) => rpc.filter(row => row.method === method);
  const receive = (message: any) => client.handleMessage(JSON.stringify(message));
  const ids = { threadId: 'thread-1', turnId: 'turn-1' };
  const settings = {
    done: false,
    emptyInterrupt: false,
    confirm: true,
    steer: () => ({ result: { turnId: ids.turnId } } as any),
    beforeStart: () => {},
  };
  client.send = payload => {
    rpc.push(payload);
    const { id, method } = payload;
    if (!method) {
      if (settings.confirm && payload.result?.answers) {
        receive({ method: 'serverRequest/resolved', params: { threadId: ids.threadId, requestId: id } });
      }
      return;
    }
    let result: any;
    switch (method) {
      case 'model/list':
        result = { data: [{ id: 'gpt-5.4', model: 'gpt-5.4', isDefault: true }] };
        break;
      case 'thread/start':
      case 'thread/resume':
        result = { thread: { id: ids.threadId }, cwd, approvalsReviewer: 'user' };
        break;
      case 'turn/start':
        settings.beforeStart();
        result = { turn: { id: ids.turnId } };
        break;
      case 'turn/steer':
        receive({ id, ...settings.steer() });
        return;
      case 'turn/interrupt':
        settings.done = true;
        result = {};
        break;
      case 'thread/read':
        result = { thread: { id: ids.threadId, cwd, turns: [{
          id: ids.turnId, status: settings.done ? 'completed' : settings.emptyInterrupt ? 'interrupted' : 'inProgress',
          items: settings.done ? [{ type: 'agentMessage', phase: 'final_answer', text: 'fixture-finished' }] : [],
        }] } };
        break;
      default: result = {};
    }
    receive({ id, result });
  };
  const provider = new OpenAINativeProviderPlugin({ clientFactory: () => client, readAuthState: () => null });
  provider.getUsage = async () => null;
  const { services } = createCodexBridgeRuntime({
    defaultCwd: cwd, locale, defaultProviderProfileId: 'local', providerPlugins: [provider],
    providerProfiles: [{
      id: 'local', providerKind: 'openai-native', displayName: 'test', createdAt: 0, updatedAt: 0,
      config: { cliBin: 'fixture', defaultModel: 'gpt-5.4' },
    }],
  });
  const cloudSessions = new WeixinCloudSessions({
    stateDir: cwd, weixinAccountId: 'bot', allowedScopes: ['dm'], getCodexAccountId: () => 'test',
    bin: 'fixture', cwd, locale, run: async () => { throw Error('unexpected Cloud turn'); },
  });
  const runtime = new WeixinBridgeRuntime({
    locale, bridgeCoordinator: services.bridgeCoordinator, cloudSessions,
    platformPlugin: {
      async start() {}, async stop() {}, async pollOnce() { return { events: [] }; },
      async sendText(payload) {
        sent.push(payload);
        return { success: true, deliveredCount: 1, deliveredText: payload.content, failedIndex: null, failedText: '', error: '' };
      },
    },
  });
  let seq = 0;
  const event = (text: string, overrides = {}): InboundTextEvent => ({
    platform: 'weixin', externalScopeId: 'dm', text, cwd,
    metadata: { weixin: { senderId: 'dm', accountId: 'bot', chatType: 'dm', messageId: String(++seq), ...overrides } },
  });
  const send = async (text: string, overrides = {}) => {
    const response = await runtime.handleInboundEvent(event(text, overrides));
    return response.messages?.map(m => m.text).join('\n') ?? '';
  };
  const active = () => services.activeTurns.resolveScopeTurn({ platform: 'weixin', externalScopeId: 'dm' });
  let running: Promise<unknown> | undefined;
  const begin = async (overrides = {}) => {
    running = send('first task', overrides);
    await until(() => !!active()?.turnId || sent.length > 0);
    assert.equal(active()?.turnId, ids.turnId, JSON.stringify(sent));
  };
  const finish = async () => {
    settings.done = true;
    await running;
    await runtime.waitForIdle();
  };
  t.after(async () => {
    await finish();
    cloudSessions.close();
    await client.stop();
    rmSync(cwd, { recursive: true, force: true });
  });
  const ask = (id: number | string, params = {}) => receive({
    id, method: 'item/tool/requestUserInput',
    params: { ...ids, itemId: 'item-' + id, isBlocking: true, questions: [choice], ...params },
  });
  const answers = () => rpc.filter(r => r.result?.answers);
  return { runtime, services, begin, finish, active, event, send, client, rpc, turns, receive, sent, settings, ids, ask, answers,
    get settled() { return running; } };
}

test('a stale empty interruption cannot drop a live WeChat question or restart the turn', async t => {
  const f = fixture(t);
  f.settings.emptyInterrupt = true;
  f.settings.beforeStart = () => f.ask(7);
  await f.begin();
  await until(() => f.turns('thread/read').length >= 3 || !f.active());
  const live = await f.services.bridgeCoordinator.reconcileActiveTurn({ platform:'weixin', externalScopeId:'dm' });
  assert.equal(live?.turnId, f.ids.turnId);
  f.settings.emptyInterrupt = false;
  await f.send('1');
  await f.finish();
  assert.equal(f.answers().length, 1);
  assert.equal(f.turns('turn/start').length, 1);
  assert.equal(f.sent.filter(r => r.content.includes('fixture-finished')).length, 1);
});

test('a busy WeChat DM steers the live turn exactly once and still rejects unrelated chat', async t => {
  const f = fixture(t);
  await f.begin();
  assert.match(await f.send('unrelated'), /请先等待/);
  const update = f.event('/补充 只改微信端\n  保留缩进');
  await Promise.all([f.runtime.handleInboundEvent(update), f.runtime.handleInboundEvent(update)]);
  assert.equal(f.turns('turn/steer').length, 1);
  assert.deepEqual(f.turns('turn/steer')[0].params, {
    threadId: f.ids.threadId, expectedTurnId: f.ids.turnId,
    input: [{ type: 'text', text: '只改微信端\n  保留缩进', text_elements: [] }],
  });
  assert.ok(f.sent.some(msg => /已补充/.test(msg.content)));
  await f.runtime.dispatchInboundEvent(f.event('/steer -- /stop'));
  assert.equal(f.turns('turn/steer')[1].params.input[0].text, '/stop');
  assert.equal(f.turns('turn/interrupt').length, 0);
  await f.finish();
  assert.equal(f.sent.filter(msg => msg.content.includes('fixture-finished')).length, 1);
  assert.match(await f.send('/steer late update'), /没有可补充|没有可操作/);
  assert.equal(f.turns('turn/start').length, 1);
  assert.equal(f.turns('turn/steer').length, 2);
});

test('steering refuses spoofed, stale, stopped, disconnected and non-text targets', async t => {
  const f = fixture(t);
  await f.begin();
  for (const changes of [{ accountId: 'other' }, { senderId: 'other' }, { chatType: 'group' }, { messageId: '' }]) {
    await f.send('/steer rejected', changes);
  }
  await f.runtime.handleInboundEvent({ ...f.event('/steer no'), attachments: [{ kind: 'image', localPath: '/unused' }] });
  await f.send('/steer');
  await f.send('/steer -h');
  const active = f.active()!;
  for (const field of ['bridgeSessionId', 'providerProfileId', 'threadId', 'turnId'] as const) {
    const previous = active[field];
    active[field] = 'changed';
    await f.send('/steer wrong');
    active[field] = previous;
  }
  active.interruptRequested = true;
  await f.send('/steer stopped');
  active.interruptRequested = false;
  f.client.connected = false;
  await f.send('/steer offline');
  f.client.connected = true;
  f.receive({ method: 'turn/completed', params: { threadId: f.ids.threadId, turn: { id: f.ids.turnId, status: 'completed' } } });
  await f.send('/steer already complete');
  assert.equal(f.turns('turn/steer').length, 0);
});

test('an uncertain or rejected steer never becomes another turn, leaks provider details or retries', async t => {
  const f = fixture(t, 'en');
  await f.begin();
  f.settings.steer = () => ({ result: { turnId: 'mismatch' } });
  assert.match(await f.send('/steer first'), /not confirm|unconfirmed/i);
  f.settings.steer = () => ({ error: { code: -32602, message: 'private reason' } });
  const rejection = await f.send('/steer next');
  assert.match(rejection, /reject|no longer|declin/i);
  assert.doesNotMatch(rejection, /private/);
  f.settings.steer = () => { throw Error('do not expose this'); };
  const lost = await f.send('/steer uncertain');
  assert.match(lost, /not confirm|unconfirmed/i);
  assert.doesNotMatch(lost, /do not expose/);
  assert.equal(f.turns('turn/start').length, 1);
  assert.equal(f.turns('turn/steer').length, 3);
});

test('Cloud selection does not steer a concurrent local turn', async t => {
  const f = fixture(t);
  await f.begin();
  await f.runtime.dispatchInboundEvent(f.event('/nc'));
  assert.match(await f.send('/steer no'), /云端/);
  assert.equal(f.turns('turn/steer').length, 0);
  await f.runtime.dispatchInboundEvent(f.event('/o -l'));
  assert.match(await f.send('/steer yes'), /已补充/);
});

const choice = {
  id: 'scope', header: '范围', question: '要修改哪个范围？',
  options: [{ label: '仅微信', description: '只改私聊' }, { label: '两端', description: '包括网页' }],
};

test('a blocking plan question arriving before turn binding is delivered once and a single number answers it', async t => {
  const f = fixture(t);
  f.settings.beforeStart = () => { f.ask(0); f.ask(0); };
  await f.begin();
  const prompts = f.sent.filter(msg => msg.content.includes('要修改'));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].content, /1\. 仅微信/);
  assert.match(prompts[0].content, /2\. 两端/);
  assert.match(await f.send('9'), /编号|选项/);
  await f.send('1', { accountId: 'another' });
  await f.send('/answer 1', { senderId: 'wrong' });
  await f.send('1', { chatType: 'group' });
  await f.send('/allow 1');
  assert.equal(f.answers().length, 0);
  const answer = f.event('2');
  await Promise.all([f.runtime.handleInboundEvent(answer), f.runtime.handleInboundEvent(answer)]);
  assert.deepEqual(f.answers(), [{ jsonrpc: '2.0', id: 0, result: { answers: { scope: { answers: ['两端'] } } } }]);
  assert.match(await f.send('/回答 1'), /没有待回答|失效/);
  await f.finish();
  assert.equal(f.turns('turn/start').length, 1);
  assert.equal(f.sent.filter(msg => msg.content.includes('fixture-finished')).length, 1);
});

test('numbered questions accept explicit options and free text as one original response, without implicit approvals', async t => {
  const f = fixture(t);
  await f.begin();
  f.ask('rpc-key', { questions: [choice, { id: 'details', question: '说明原因', header: '', options: null }] });
  const prompt = await f.send('/answer');
  const keys = [...new Set(prompt.match(/\bq[0-9a-f]{8}\b/g))];
  assert.equal(keys.length, 2, prompt);
  assert.match(await f.send('1'), /题号/);
  assert.match(await f.send('/回答 qffffffff 1'), /失效|找不到/);
  assert.match(await f.send('/回答 ' + keys[0] + ' 1'), /已记录/);
  assert.equal(f.answers().length, 0);
  assert.match(await f.send('/回答 ' + keys[0] + ' 2'), /失效|找不到/);
  const result = await f.send('/answer ' + keys[1] + ' 保留换行\n  test');
  assert.match(result, /已确认|已回答/);
  assert.deepEqual(f.answers(), [{ jsonrpc: '2.0', id: 'rpc-key', result: { answers: {
    scope: { answers: ['仅微信'] }, details: { answers: ['保留换行\n  test'] },
  } } }]);
});

test('resolved requests, wrong turns, duplicates, optional questions and sensitive requests stay separate', async t => {
  const f = fixture(t);
  await f.begin();
  f.ask(1, { turnId: 'stale' });
  f.ask(2, { threadId: 'different' });
  f.ask(3, { isBlocking: false });
  assert.equal(f.sent.length, 0);
  assert.match(await f.send('/answer'), /可选/);
  const resolve = (requestId: number | string, threadId = f.ids.threadId) =>
    f.receive({ method: 'serverRequest/resolved', params: { threadId, requestId } });
  resolve('3');
  resolve(3, 'wrong');
  assert.match(await f.send('/answer'), /要修改/);
  resolve(3);
  f.ask(3);
  assert.doesNotMatch(await f.send('/answer'), /要修改/);
  f.ask(4, { questions: [{ ...choice, isSecret: true, question: 'sensitive-content' }] });
  f.ask(5, { questions: [{ ...choice, question: '请提供你的 API Key' }] });
  assert.match(await f.send('/回答'), /受信任/);
  await f.send('1');
  await f.send('/answer untrusted');
  assert.doesNotMatch(JSON.stringify(f.sent), /sensitive-content|API Key|untrusted/);
  assert.equal(f.answers().length, 0);
});

test('when two prompts overlap or approval is pending a bare number cannot choose for the user', async t => {
  const f = fixture(t);
  await f.begin();
  f.ask(1);
  f.ask('1');
  assert.match(await f.send('1'), /题号/);
  assert.equal(f.answers().length, 0);
  f.receive({ method: 'serverRequest/resolved', params: { threadId: f.ids.threadId, requestId: 1 } });
  f.receive({ id: 'approval', method: 'item/fileChange/requestApproval', params: { ...f.ids, itemId: 'approval' } });
  assert.match(await f.send('2'), /回答|answer/);
  assert.equal(f.answers().length, 0);
  await f.send('/回答 2');
  assert.equal(f.answers()[0]?.id, '1');
  assert.equal(f.client.getPendingApprovals().length, 1);
});

test('questions become inert after a stop, disconnect or terminal signal', async t => {
  for (const stop of ['disconnect', 'terminal', 'stop']) {
    const f = fixture(t);
    await f.begin();
    f.ask('input');
    if (stop === 'disconnect') {
      await f.client.stop();
      f.client.connected = true;
    } else if (stop === 'terminal') {
      f.receive({ method: 'turn/completed', params: { threadId: f.ids.threadId, turn: { id: f.ids.turnId } } });
    } else {
      await f.send('/stop');
    }
    await f.send('/answer 1');
    assert.equal(f.answers().length, 0, stop);
    await f.finish();
  }
});

test('a Cloud route never forwards a number meant for a pending local question', async t => {
  const f = fixture(t);
  await f.begin();
  f.ask(101);
  await f.runtime.dispatchInboundEvent(f.event('/nc'));
  assert.match(await f.send('2'), /云端/);
  assert.match(await f.send('/回答 1'), /云端/);
  assert.equal(f.answers().length, 0);
  await f.runtime.dispatchInboundEvent(f.event('/o -l'));
  assert.match(await f.send('/回答 1'), /已确认|已回答/);
  assert.equal(f.answers().length, 1);
});

test('an early resolution, expired optional question and stale RPC cannot be answered later', async t => {
  const f = fixture(t, 'en');
  f.settings.beforeStart = () => {
    f.ask('before');
    f.receive({ method: 'serverRequest/resolved', params: { threadId: f.ids.threadId, requestId: 'before' } });
    f.ask('cross', { turnId: 'other' });
  };
  await f.begin();
  assert.equal(f.sent.length, 0);
  assert.match(JSON.stringify(f.turns('turn/start')[0]), /request_user_input/);
  f.ask('optional', { isBlocking: false, autoResolutionMs: 15 });
  assert.match(await f.send('1'), /answer/i);
  await delay(25);
  assert.match(await f.send('/an 1'), /no pending/i);
  assert.equal(f.answers().length, 0);
  f.ask('new');
  assert.match(await f.send('/an -- 123'), /confirmed/);
  assert.equal(f.answers()[0].id, 'new');
  assert.deepEqual(f.answers()[0].result.answers.scope.answers, ['123']);
  assert.equal(f.turns('turn/start').length, 1);
});

test('an uncertain answer survives neither an acknowledgement mismatch nor a transport loss', async t => {
  const f = fixture(t, 'en');
  await f.begin();
  f.settings.confirm = false;
  f.ask(7);
  const inbound = f.event('/answer 1');
  const result = f.runtime.handleInboundEvent(inbound);
  await until(() => f.answers().length === 1);
  await f.runtime.handleInboundEvent(inbound);
  f.receive({ method: 'serverRequest/resolved', params: { threadId: f.ids.threadId, requestId: '7' } });
  f.receive({ method: 'serverRequest/resolved', params: { threadId: 'elsewhere', requestId: 7 } });
  await f.client.stop();
  f.client.connected = true;
  assert.match((await result).messages[0].text, /not confirm|unconfirmed/i);
  await f.send('/answer 2');
  await f.finish();
  assert.equal(f.answers().length, 1);
  assert.equal(f.turns('turn/start').length, 1);
  assert.equal(f.sent.some(msg => msg.content.includes('fixture-finished')), false);
});

test('a partial answer cannot cross requests with the same question id, even for unusual object keys', async t => {
  const f = fixture(t);
  await f.begin();
  f.ask('group', { questions: [{ ...choice, id: '__proto__' }, { ...choice, id: 'constructor' }] });
  const [first, second] = (await f.send('/answer')).match(/\bq[a-f0-9]{8}\b/g)!;
  const answer = f.event('/回答 ' + first + ' 1');
  await f.runtime.handleInboundEvent(answer);
  f.ask('next');
  await f.runtime.handleInboundEvent(answer);
  assert.equal(f.answers().length, 0);
  await f.send('/回答 ' + second + ' 2');
  assert.deepEqual(f.answers()[0].result.answers, {
    ['__proto__']: { answers: ['仅微信'] }, constructor: { answers: ['两端'] },
  });
  f.ask('malformed', { questions: [choice, choice] });
  assert.match(await f.send('/answer'), /受信任/);
  await f.send('1');
  assert.equal(f.answers().length, 1);
});

test('WeChat reads a bounded same-turn plan, aggregate file count and MCP progress only on demand', async t => {
  const f = fixture(t);
  const update = (method: string, extra: object) => f.receive({ method, params: { ...f.ids, ...extra } });
  f.settings.beforeStart = () => {
    update('turn/plan/updated', { plan: [
      { step: '检查仓库', status: 'completed' },
      { step: '运行测试', status: 'inProgress' },
      { step: '未开始的隐私内容', status: 'pending' },
    ], explanation: 'private explanation' });
    update('turn/diff/updated', { diff: 'diff --git a/hidden b/hidden\n+secret-source' });
  };
  await f.begin();
  const diff = [
    'diff --git a/path-private b/path-private', '--- a/path-private', '+++ b/path-private',
    '@@ -1 +1 @@', '-secret-source', '+other',
    'diff --git a/old b/new', 'rename from old', 'rename to new',
    'diff --git a/pic b/pic', 'Binary files a/pic and b/pic differ',
    'diff --git a/path-private b/path-private',
  ].join('\n');
  update('item/started', { item: { type: 'mcpToolCall', id: 'a' } });
  for (let n = 1; n <= 60; n++) {
    update('turn/diff/updated', { diff });
    update('item/mcpToolCall/progress', { itemId: 'a', message: '扫描文件 ' + n + '/80' });
  }
  update('turn/plan/updated', { turnId: 'different', plan: [{ status: 'inProgress', step: 'other step' }] });
  update('turn/diff/updated', { threadId: 'different', diff: '' });
  update('item/mcpToolCall/progress', { itemId: 'a', threadId: 'different', message: 'wrong thread' });
  update('item/mcpToolCall/progress', { itemId: 'unbound', message: 'unbound tool' });
  update('item/completed', { item: { type: 'mcpToolCall', id: 'different' } });
  assert.equal(f.sent.length, 0);
  for (const cmd of ['/st', '/st -d']) {
    const status = await f.send(cmd);
    assert.match(status, /运行测试/);
    assert.match(status, /1\/3/);
    assert.match(status, /改动.*3.*文件/);
    assert.match(status, /MCP.*扫描文件 60\/80/);
    assert.match(status, /\/补充/);
    assert.doesNotMatch(status, /未开始的隐私内容|private|other step|secret-source|wrong thread|unbound tool|59\/80/);
  }
  update('turn/plan/updated', { plan: [] });
  update('turn/diff/updated', { diff: '--- a/f\n+++ b/f\n@@ -1 +1 @@\n--- old\n+++ new\n' });
  update('item/started', { item: { type: 'mcpToolCall', id: 'b' } });
  update('item/mcpToolCall/progress', { itemId: 'b', message: '并行工具' });
  assert.match(await f.send('/st'), /并行工具/);
  update('item/completed', { item: { type: 'mcpToolCall', id: 'b' } });
  assert.match(await f.send('/st'), /扫描文件 60\/80/);
  update('item/completed', { item: { type: 'mcpToolCall', id: 'a' } });
  update('item/mcpToolCall/progress', { itemId: 'a', message: 'late message' });
  const replaced = await f.send('/st');
  assert.match(replaced, /改动.*1.*文件/);
  assert.doesNotMatch(replaced, /运行测试|1\/3|扫描文件|late message/);
  await f.finish();
  update('turn/plan/updated', { plan: [{ status: 'inProgress', step: 'late plan' }] });
  assert.doesNotMatch(await f.send('/st'), /late plan|改动.*文件|\/补充/);
  assert.equal(f.sent.filter(r => r.content.includes('fixture-finished')).length, 1);
});

test('status reports required decisions separately from optional questions and approval prompts', async t => {
  const f = fixture(t);
  await f.begin();
  const resolve = (requestId: string) => f.receive({
    method: 'serverRequest/resolved', params: { requestId, threadId: f.ids.threadId },
  });
  f.ask('optional', { isBlocking: false });
  assert.equal(f.sent.length, 0);
  const optional = await f.send('/st');
  assert.match(optional, /可选.*\/回答/);
  assert.doesNotMatch(optional, /等待.*回答/);
  f.ask('required');
  f.receive({ id: 'approval', method: 'item/fileChange/requestApproval', params: { ...f.ids, itemId: 'x' } });
  const pending = await f.send('/st');
  assert.match(pending, /等待.*回答.*\/回答/);
  assert.match(pending, /等待.*审批.*\/allow/);
  assert.doesNotMatch(pending, /哪个范围|仅微信/);
  resolve('approval');
  resolve('optional');
  const question = await f.send('/st -d');
  assert.doesNotMatch(question, /可选.*\/回答|等待.*审批/);
  assert.match(question, /等待.*回答/);
  await f.send('1');
  assert.equal(f.answers().length, 1);
  assert.doesNotMatch(await f.send('/st'), /等待.*回答|等待.*审批/);
  f.ask('sensitive', { questions: [{ ...choice, isSecret: true, question: 'secret-body' }] });
  const restricted = await f.send('/st');
  assert.match(restricted, /受信任/);
  assert.doesNotMatch(restricted, /secret-body/);
});

test('progress cannot cross accounts, chats or sessions, and ignores untrusted or incomplete content', async t => {
  const f = fixture(t, 'en');
  await f.begin();
  const update = (method: string, extra: object) => f.receive({ method, params: { ...f.ids, ...extra } });
  update('turn/plan/updated', { plan: [{ step: 'Run fixtures', status: 'inProgress' }] });
  update('turn/diff/updated', { diff: 'an unknown format' });
  update('item/started', { item: { type: 'mcpToolCall', id: 'tool' } });
  update('item/mcpToolCall/progress', { itemId: 'tool', message: 'API key = do-not-send' });
  for (const overrides of [{ accountId: 'other' }, { senderId: 'other' }, { chatType: 'group' }]) {
    assert.doesNotMatch(await f.send('/st', overrides), /Run fixtures|\/steer/);
  }
  const active = f.active()!;
  const id = active.bridgeSessionId;
  active.bridgeSessionId = 'other';
  assert.doesNotMatch(await f.send('/st'), /Run fixtures|\/steer/);
  active.bridgeSessionId = id;
  const status = await f.send('/st');
  assert.match(status, /Run fixtures/);
  assert.doesNotMatch(status, /do-not-send|API key|unknown format|files? changed/i);
  update('turn/plan/updated', { plan: [{ step: 'new step', status: 'mystery' }] });
  update('turn/diff/updated', { diff: '' });
  update('item/started', { item: { type: 'mcpToolCall', id: 'another' } });
  update('item/mcpToolCall/progress', { itemId: 'another', message: 'One line\n' + 'text '.repeat(900) + 'hidden tail' });
  const short = await f.send('/st');
  assert.match(short, /0 files? changed/i);
  assert.match(short, /MCP progress.*One line/);
  assert.doesNotMatch(short, /Run fixtures|new step|hidden tail/);
  assert.ok(short.length < 1400);
  await f.send('/stop');
  assert.doesNotMatch(await f.send('/st'), /One line|files? changed|\/steer/i);
});

test('losing a connection with both a question and an approval releases the DM without answering either', async t => {
  const f = fixture(t, 'en');
  await f.begin();
  f.ask('question');
  f.receive({ id: 'approval', method: 'item/fileChange/requestApproval', params: { ...f.ids, itemId: 'files' } });
  assert.equal(f.active()?.pendingApprovals.length, 1);
  await f.client.stop();
  f.client.connected = true;
  // A read on the replacement connection still reports the old turn as running.
  await f.settled;
  assert.equal(f.active(), null);
  assert.equal(f.client.getPendingApprovals().length, 0);
  assert.match(await f.send('/answer 2'), /no pending/i);
  assert.equal(f.answers().length, 0);
  assert.equal(f.turns('turn/start').length, 1);
  assert.equal(f.rpc.filter(r => r.id === 'approval').length, 0);
});
