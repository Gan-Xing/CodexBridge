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
    steer: () => ({ result: { turnId: ids.turnId } } as any),
    beforeStart: () => {},
  };
  client.send = payload => {
    rpc.push(payload);
    const { id, method } = payload;
    if (!method) return;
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
          id: ids.turnId, status: settings.done ? 'completed' : 'inProgress',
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
  return { runtime, services, begin, finish, active, event, send, client, rpc, turns, receive, sent, settings, ids };
}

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
