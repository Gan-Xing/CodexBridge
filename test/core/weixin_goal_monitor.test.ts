import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WeixinDeliveryJournal } from '../../src/platforms/weixin/delivery_journal.js';
import { WeixinGoalMonitor } from '../../src/core/weixin_goal_monitor.js';
import { WeixinBridgeRuntime } from '../../src/runtime/weixin_bridge_runtime.js';
import type { ProviderThreadGoal } from '../../src/types/provider.js';

const initial: ProviderThreadGoal = {
  threadId: 'local-00000001', objective: 'private test sentence', status: 'active', createdAt: '100',
};
function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'wx-goal-'));
  const open = (bot = 'bot') => new WeixinDeliveryJournal(join(home, 'accounts'), bot);
  let journal = open();
  let account = 'initial user';
  let reads = 0;
  let goal: ProviderThreadGoal | null = { ...initial };
  const source = {
    account: () => account,
    read: async () => { reads++; return goal; },
  };
  let monitor = new WeixinGoalMonitor(journal, () => source);
  const watch = (peer = 'dm-1') => monitor.watch('profile', initial, account, peer, 'zh-CN');
  t.after(async () => {
    await monitor.close();
    journal.close();
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    get journal() { return journal; },
    get monitor() { return monitor; },
    get reads() { return reads; },
    source, watch,
    update: (value: Partial<ProviderThreadGoal> | null) => { goal = value ? { ...initial, ...value } : null; },
    login: (value: string) => { account = value; },
    async restart(bot = 'bot') {
      await monitor.close();
      journal.close();
      journal = open(bot);
      journal.recover();
      monitor = new WeixinGoalMonitor(journal, () => source);
    },
  };
}

test('goal completion survives a bridge restart and enters the original bot and DM outbox once', async t => {
  const f = fixture(t);
  f.watch();
  assert.doesNotMatch(JSON.stringify(f.journal.goalWatches()), /private test|initial user/);
  await f.monitor.check();
  assert.equal(f.journal.outbox().length, 0);
  await f.restart('other');
  f.update({ status:'complete' });
  await f.monitor.check();
  assert.equal(f.journal.outbox().length, 0);
  await f.restart();
  await Promise.all([f.monitor.check(), f.monitor.check()]);
  await f.restart();
  await f.monitor.check();
  const rows = f.journal.outbox();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].scope, 'dm-1');
  const reply = f.journal.read(rows[0].id);
  assert.ok(reply.notification);
  assert.match(reply.chunks[0].text, /00000001.*已完成/s);
  assert.doesNotMatch(reply.chunks[0].text, /private test|initial user/);
  assert.equal(f.journal.goalWatches().length, 0);
  assert.equal(f.reads, 2);
});

test('a dormant native goal gets a single resume hint, without activating it or claiming it ran', async t => {
  const f = fixture(t);
  f.watch();
  f.update({ loaded: false });
  f.monitor.start();
  await f.monitor.close();
  const [row] = f.journal.outbox();
  const text = f.journal.read(row.id).chunks[0].text;
  assert.match(text, /未加载.*\/goal resume/);
  assert.doesNotMatch(text, /已完成/);
  assert.equal(f.journal.goalWatches().length, 0);
});

test('missing, replaced, or cross-account goals cannot deliver stale notices', async t => {
  const f = fixture(t);
  for (const update of [null, { status:'complete', createdAt:'101' }, { objective:'other', status:'blocked' },
    { threadId:'another-thread', status:'complete' }]) {
    f.watch();
    f.update(update);
    await f.monitor.check();
    assert.equal(f.journal.goalWatches().length, 0);
  }
  f.update({ status:'complete' });
  const before = f.reads;
  f.watch();
  f.login('other');
  await f.monitor.check();
  assert.equal(f.reads, before);
  f.watch();
  f.source.read = async () => { f.login('changed during read'); return { ...initial, status:'complete' }; };
  await f.monitor.check();
  assert.deepEqual(f.journal.outbox(), []);
  assert.deepEqual(f.journal.goalWatches(), []);
});

test('a stale read cannot consume a new activation and an RPC failure retries without a duplicate', async t => {
  const f = fixture(t);
  f.watch();
  f.source.read = async () => {
    f.watch('dm-2');
    return { ...initial, status:'complete' };
  };
  await f.monitor.check();
  assert.deepEqual(f.journal.outbox(), []);
  assert.deepEqual(f.journal.goalWatches().map(row => row.scope), ['dm-2']);
  f.source.read = async () => { throw new Error('private'); };
  await f.monitor.check();
  const [watch] = f.journal.goalWatches();
  assert.ok(watch);
  f.source.read = async () => ({ ...initial, status:'blocked' });
  await f.monitor.check();
  f.journal.settleGoal(watch, 'duplicate');
  const rows = f.journal.outbox();
  assert.equal(rows.length,1);
  assert.equal(rows[0].scope,'dm-2');
  assert.match(f.journal.read(rows[0].id).chunks[0].text, /受阻/);
});

test('serving a restarted bot sends the stored result during a long poll without a new inbound message', async t => {
  const f = fixture(t);
  f.watch();
  await f.restart();
  f.update({ status:'complete' });
  const delivered: string[] = [];
  let finish: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  let sent: () => void;
  const received = new Promise<void>(resolve => { sent = resolve; });
  const platformPlugin = {
    async start() {},
    async stop() { finish(); },
    async sendText() { throw new Error('No inbound event should have triggered a reply'); },
    async pollOnce() { await stopped; return { events:[] }; },
    openDeliveryJournal: () => f.journal,
    async resumePendingNotifications() {
      for (const id of f.journal.dueNotifications()) {
        const reply = f.journal.read(id);
        delivered.push(reply.scope + ' ' + reply.chunks[0].text);
        f.journal.save(reply, 'sent');
        sent();
      }
    },
  };
  const bridge = new WeixinBridgeRuntime({
    platformPlugin, internalThreadCleanupMs:0,
    bridgeCoordinator:{
      attachGoalJournal(journal) { assert.equal(journal,f.journal); return f.monitor; },
      async handleInboundEvent() { throw new Error('No prompt should have run'); },
    },
  });
  const serving = bridge.start();
  let timer: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([received, new Promise<void>((_,reject) => {
      timer = setTimeout(() => reject(new Error('No completion during long poll')), 8000);
    })]);
  } finally {
    clearTimeout(timer);
    await bridge.stop();
    await serving;
  }
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /^dm-1 .*已完成/s);
  assert.equal(f.journal.outbox()[0].state, 'delivered');
  assert.equal(f.reads, 1);
});
