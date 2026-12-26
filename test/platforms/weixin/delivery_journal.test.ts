import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseWeixinResponse } from '../../../src/platforms/weixin/official/api.js';
import { WeixinDeliveryJournal, inboundJournalKey } from '../../../src/platforms/weixin/delivery_journal.js';
import { WeixinPlatformPlugin } from '../../../src/platforms/weixin/plugin.js';
import { WeixinAccountStore } from '../../../src/platforms/weixin/account_store.js';
import { loadWeixinConfig } from '../../../src/platforms/weixin/config.js';
import { WeixinPoller } from '../../../src/platforms/weixin/poller.js';

function setup(t, { openJournal = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-delivery-'));
  const rootDir = path.join(root, 'accounts');
  const accountStore = new WeixinAccountStore({ rootDir });
  const config = loadWeixinConfig({ env: { WEIXIN_ACCOUNT_ID: 'test' }, accountStore, stateDir: root });
  const plugin = new WeixinPlatformPlugin({ accountStore, config, chunkIntervalMs: 0 });
  const journal = openJournal ? plugin.openDeliveryJournal() : null;
  t.after(() => {
    // Node runs after hooks in registration order. Windows requires the
    // SQLite handle to be closed before removing its directory.
    journal?.close();
    fs.rmSync(root, { force: true, recursive: true });
  });
  return { plugin, rootDir, journal };
}

test('iLink preserves adjacent 64-bit message IDs including outbound receipts', () => {
  const data = parseWeixinResponse<any>('{"msgs":[{"message_id":9007199254740996},{"message_id":9007199254740997}],"message_id":9223372036854775807,"ret":0}');
  assert.deepEqual(data.msgs.map(m => m.message_id), ['9007199254740996','9007199254740997']);
  assert.equal(data.message_id, '9223372036854775807');
  assert.equal(data.ret, 0);
});

test('delivery uses the chat language without changing replies to other chats', async t => {
  const { createCodexBridgeRuntime } = await import('../../../src/runtime/bootstrap.js');
  const { WeixinBridgeRuntime } = await import('../../../src/runtime/weixin_bridge_runtime.js');
  const { plugin } = setup(t, { openJournal: true });
  const { bridgeCoordinator } = createCodexBridgeRuntime({ locale: 'en' }).services;
  const sent = new Map<string, string>();
  const runtime = new WeixinBridgeRuntime({
    bridgeCoordinator,
    platformPlugin: {
      async start() {}, async stop() {}, async pollOnce() { return { events: [] }; },
      deliveryCommand: plugin.deliveryCommand.bind(plugin),
      async sendText({ externalScopeId, content }) {
        sent.set(externalScopeId, content);
        return { success: true, deliveredCount: 1, deliveredText: content, failedIndex: null, failedText: '', error: '' };
      },
    },
  });
  const send = async (externalScopeId: string, text: string) => {
    sent.delete(externalScopeId);
    await runtime.handleInboundEvent({ platform: 'weixin', externalScopeId, text });
    return sent.get(externalScopeId);
  };
  assert.match(await send('a', '/delivery'), /No outstanding/);
  await send('b', '/lang zh');
  assert.match(await send('b', '/dl'), /没有待处理/);
  assert.match(await send('a', '/dl -r 99'), /no matching/);
  assert.match(await send('b', '/delivery confirm 99'), /没有对应/);
  await send('b', '/lang en');
  assert.match(await send('b', '/dl'), /No outstanding/);
});

test('batch is durable before cursor commit and an interrupted command is not executed again', async t => {
  const { rootDir } = setup(t);
  const input = ['81','82'].map(messageId => ({ platform: 'weixin', externalScopeId: 'u', text: '/new', metadata: { weixin: { messageId } } }));
  let store = new WeixinDeliveryJournal(rootDir, 'test');
  store.receive(input,'before');
  const [first] = store.received();
  assert.equal(store.begin(inboundJournalKey(first)), true);
  store.close();
  store = new WeixinDeliveryJournal(rootDir, 'test');
  let seen = 0;
  let held = 'before';
  const poller = new WeixinPoller({
    plugin: {
      openDeliveryJournal: () => store,
      loadSyncCursor: () => held,
      async pollOnce() {
        poller.stop();
        return { events: input, syncCursor: 'after' };
      },
      async commitSyncCursor(cursor) { held = cursor; },
    },
    onEvent: async () => { seen++; },
  });
  await poller.start();
  assert.equal(held, 'after');
  assert.equal(seen, 1);
  assert.match(store.status('u'), /执行中断/);
  store.close();
});

test('after an unknown network receipt only the owner can resolve the exact chunk', async t => {
  const { plugin } = setup(t);
  const journal = plugin.openDeliveryJournal();
  const id = journal.enqueue('request', 'final', 'u', ['first','second','third']);
  const sent: string[] = [];
  plugin.client = { async sendMessage({text}) {
    sent.push(text);
    if (text === 'second') throw new Error('connection closed after write');
    return { message_id: '9007199254740997' };
  } } as any;
  await plugin.resumePendingReplies();
  await plugin.resumePendingReplies();
  assert.deepEqual(sent, ['first','second']);
  assert.equal(journal.read(id).chunks[0].receipt,'9007199254740997');
  assert.match(journal.status('u'), /待确认/);
  assert.equal(plugin.deliveryCommand('u', '/dl -h'), null);
  assert.equal(plugin.deliveryCommand('u', '/dl'), plugin.deliveryCommand('u', '/delivery'));
  plugin.deliveryCommand('u', '/dl -- confirm ' + id);
  plugin.deliveryCommand('u', '/dl -- resend ' + id);
  plugin.deliveryCommand('other', '/dl -ok ' + id);
  assert.match(journal.status('u'), /待确认/);
  plugin.deliveryCommand('u', '/dl -ok ' + id);
  await plugin.resumePendingReplies();
  assert.deepEqual(sent,['first','second','third']);
  assert.equal(journal.read(id).chunks.every(c => c.state === 'sent'),true);
  journal.close();
});

test('restart resumes only unsent reply chunks and quarantines a write without a saved receipt', async t => {
  const { plugin, rootDir } = setup(t);
  const journal = plugin.openDeliveryJournal();
  const id = journal.enqueue('req', 'final', 'u', ['aa','bb']);
  const reply = journal.read(id);
  Object.assign(reply.chunks[0], { state:'sent', receipt:'42', text:'' });
  reply.chunks[1].state='sending';
  journal.save(reply,'sending');
  journal.close();
  const restored = new WeixinDeliveryJournal(rootDir, 'test');
  restored.recover();
  assert.deepEqual(restored.due(),[]);
  assert.equal(restored.read(id).chunks[1].state,'unknown');
  assert.equal(restored.resolve('u',id,false),true);
  assert.deepEqual(restored.due(),[id]);
  assert.equal(restored.read(id).chunks[0].state,'sent');
  restored.close();
});

test('durable turns send typing and one final request even when a preview and the final have identical text and the receipt is lost', async t => {
  const { WeixinBridgeRuntime } = await import('../../../src/runtime/weixin_bridge_runtime.js');
  const { plugin } = setup(t);
  const journal = plugin.openDeliveryJournal();
  const input = { platform: 'weixin', externalScopeId: 'u', text: 'hello', metadata: { weixin: { messageId: '83' } } };
  journal.receive([input], 'before');
  const [event] = journal.received();
  const sends = [];
  plugin.client = { async sendMessage(params) {
    sends.push(params.text);
    throw new Error('post-write connection reset');
  } } as any;
  const typing = [];
  plugin.sendTyping = async p => { typing.push(p.status); return null; };
  const runtime = new WeixinBridgeRuntime({ platformPlugin: plugin as any, previewSoftTargetBytes: 1, previewIntervalMs: 0,
    bridgeCoordinator: { async handleInboundEvent(_e, { onProgress }) {
      await onProgress({ outputKind: 'final_answer', text: 'hello!', delta: 'hello!' });
      return { type: 'message', messages: [{ text: 'hello!' }], meta: {codexTurn: { outputState: 'complete' }} };
    } },
  });
  await runtime.handleInboundEvent(event);
  await plugin.resumePendingReplies();
  assert.deepEqual(sends, ['hello!']);
  assert.ok(typing.includes('start'));
  assert.ok(typing.includes('stop'));
  assert.match(journal.status('u'), /待确认/);
  journal.close();
});

test('a confirmed text receipt never hides an interrupted attachment or a post-reply command', t => {
  const {rootDir} = setup(t);
  const journal = new WeixinDeliveryJournal(rootDir, 'test');
  const events = ['91','92'].map(messageId => ({platform:'weixin', externalScopeId:'u', text:'task',metadata:{weixin:{messageId}}}));
  journal.receive(events,'cursor');
  const keys = journal.received().map(inboundJournalKey);
  for (const key of keys) {
    journal.begin(key);
    const id = journal.enqueue(key,'final','u',['done']);
    const reply = journal.read(id);
    reply.chunks[0] = {...reply.chunks[0],text:'',state:'sent',receipt:'940'};
    journal.save(reply, 'sent');
  }
  journal.mediaPending(keys[0], true);
  journal.recover();
  assert.match(journal.status('u'), /附件投递未确认/);
  assert.match(journal.status('u'), /执行中断/);
  assert.equal(journal.dismiss('other',keys[0].slice(0,12)),false);
  assert.equal(journal.dismiss('u',keys[0].slice(0,12)),true);
  assert.equal(journal.dismiss('u',keys[1].slice(0,12)),true);
  assert.match(journal.status('u'), /没有待处理/);
  journal.close();
});

test('pruning completed deliveries preserves the highest issued confirmation number', async t => {
  const { rootDir } = setup(t);
  const journal = new WeixinDeliveryJournal(rootDir, 'test');
  const first = journal.enqueue('old', 'final', 'u', ['text']);
  const reply = journal.read(first);
  reply.chunks[0] = { ...reply.chunks[0], text:'', state:'sent' };
  journal.save(reply, 'sent');
  journal.close();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 45 * 86400_000 });
  const again = new WeixinDeliveryJournal(rootDir, 'test');
  again.recover();
  assert.ok(again.enqueue('new','final','u',['text']) > first);
  again.close();
});

test('expired or interrupted questions cannot reappear after late delivery, recovery or a retry', t => {
  const { journal: store } = setup(t, { openJournal: true });
  const first = store.enqueue('task', 'question:a', 'dm', ['first', 'second']);
  const late = store.read(first);
  store.save(late, 'sending');
  store.expireQuestion('task', 'question:a');
  assert.equal(store.save(late, 'pending'), false);
  assert.deepEqual(store.read(first).chunks, []);
  assert.equal(store.enqueue('task', 'question:a', 'dm', ['retry']), first);
  const next = store.enqueue('task', 'question:b', 'dm', ['blocked']);
  const manual = store.enqueue('query', 'question:list', 'dm', ['manual']);
  store.save(store.read(manual), 'unknown');
  const final = store.enqueue('task', 'final', 'dm', ['result']);
  store.expireQuestion('task', 'final');
  assert.deepEqual(store.due(), [next, final]);
  store.recover();
  assert.deepEqual(store.due(), [final]);
  assert.deepEqual(store.read(next).chunks, []);
  assert.deepEqual(store.read(manual).chunks, []);
  assert.equal(store.read(final).chunks[0].text, 'result');
});

test('a question that expires while waiting for the WeChat send gate is dropped before network I/O', async t => {
  const { plugin, journal } = setup(t, { openJournal: true });
  const sends: string[] = [];
  plugin.client = { async sendMessage({ text }) {
    sends.push(text);
    return { ret: 0, message_id: String(sends.length) };
  } } as any;
  let release!: () => void;
  const held = plugin.runWithMessageSendGate(() => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setImmediate(resolve));
  const prompt = plugin.sendText({ externalScopeId: 'dm', content: 'obsolete', replyKey: 'task', part: 'question:a' });
  plugin.expireQuestion('task', 'question:a');
  release();
  await held;
  await prompt;
  await plugin.sendText({ externalScopeId: 'dm', content: 'done', replyKey: 'task' });
  await plugin.resumePendingReplies();
  assert.deepEqual(sends, ['done']);
});

test('a rate-limited WeChat question can be resolved while its final reply is delivered exactly once', async t => {
  const { WeixinBridgeRuntime } = await import('../../../src/runtime/weixin_bridge_runtime.js');
  const { plugin, journal } = setup(t, { openJournal: true });
  const event = { platform: 'weixin', externalScopeId: 'u', text: 'work', metadata: { weixinDeliveryKey: 'limited' } };
  const sends: string[] = [];
  const prompt = new AbortController();
  plugin.client = { async sendMessage({ text }) {
    sends.push(text);
    if (text === 'question') return { ret: -2 };
    return { ret: 0, message_id: 'receipt' };
  } } as any;
  plugin.sendTyping = async () => {};
  const runtime = new WeixinBridgeRuntime({
    platformPlugin: plugin as any,
    bridgeCoordinator: { async handleInboundEvent(_e, { onQuestion, onProgress }) {
      onQuestion!('question', 'a', prompt.signal);
      await new Promise(resolve => setImmediate(resolve));
      await onProgress!({ outputKind: 'final_answer', text: 'done', delta: 'done' });
      prompt.abort();
      return { type: 'message', messages: [{ text: 'done' }], meta: { codexTurn: { outputState: 'complete' } } };
    } },
  });
  await runtime.handleInboundEvent(event);
  await runtime.waitForIdle();
  assert.deepEqual(journal.read(journal.enqueue('limited', 'question:a', 'u', ['retry'])).chunks, []);
  await runtime.handleInboundEvent(event);
  journal.recover();
  await plugin.resumePendingReplies();
  assert.deepEqual(sends, ['question', 'done']);
});
