import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { WeixinAccountStore } from '../../../src/platforms/weixin/account_store.js';
import { loadWeixinConfig } from '../../../src/platforms/weixin/config.js';
import { WeixinPlatformPlugin } from '../../../src/platforms/weixin/plugin.js';
import { WeixinPoller } from '../../../src/platforms/weixin/poller.js';
import { runOutbox } from '../../../src/platforms/weixin/outbox.js';
import { _resetContextTokenStoreForTest, setContextToken } from '../../../src/platforms/weixin/official/context_tokens.js';

function dm(messageId: string, senderId = 'owner', chatType = 'dm') {
  return { platform: 'weixin', externalScopeId: senderId, text: 'incoming',
    metadata: { weixin: { senderId, chatType, messageId, contextTokenPresent: true } } };
}

function setup(t: TestContext) {
  _resetContextTokenStoreForTest();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge outbox '));
  const rootDir = path.join(stateDir, 'weixin', 'accounts');
  const accountStore = new WeixinAccountStore({ rootDir });
  accountStore.saveAccount({ accountId: 'bot', token: 'private-token', baseUrl: 'https://example.invalid', userId: 'owner' });
  const config = loadWeixinConfig({ stateDir, accountStore, env: {} });
  const plugin = new WeixinPlatformPlugin({ config, accountStore, chunkIntervalMs: 0 });
  plugin.running = true;
  const journal = plugin.openDeliveryJournal();
  const fresh = (token = 'first') => setContextToken(rootDir, 'bot', 'owner', token);
  fresh();
  journal.receive([dm('1')], null);
  const notify = (...args: string[]) => runOutbox('notify', ['--state-dir', stateDir, ...args], {});
  t.after(() => {
    journal.close();
    fs.rmSync(stateDir, { recursive: true, force: true });
  });
  return { stateDir, accountStore, config, plugin, journal, notify, fresh };
}

test('separate CLI process appends literal text while the account journal is open, without claiming the serve lock', async t => {
  const { stateDir, plugin, journal } = setup(t);
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, ['--import','tsx','src/cli.ts','weixin',...args,
      '--state-dir', stateDir, '--account', 'bot'], { encoding: 'utf8', env: { ...process.env, WEIXIN_DM_POLICY: 'open' } });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const { id } = cli('notify','--text','/restart','--title','build');
  assert.deepEqual(journal.due(), []);
  assert.deepEqual(journal.dueNotifications(), [id]);
  assert.deepEqual(journal.received().map(e => e.text), ['incoming']);
  assert.ok(!fs.existsSync(path.join(stateDir, 'runtime', 'weixin-serve.lock')));
  const sends = [];
  plugin.client = { sendMessage: async args => { sends.push(args); return { ret: 0, message_id: '101' }; } } as any;
  await Promise.all([plugin.resumePendingNotifications(), plugin.resumePendingNotifications()]);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].toUserId, 'owner');
  assert.match(sends[0].text, /build\s+\/restart/);
  const status = cli('outbox');
  assert.equal(status.notifications[0].state, 'delivered');
  assert.doesNotMatch(JSON.stringify(status), /private-token|restart|build/);
  assert.equal(journal.read(id).chunks[0].text, '');
});

test('rejects ambiguous recipients, groups, cross-account sends, and policy changes at delivery', async t => {
  const { journal, accountStore, plugin, notify, config } = setup(t);
  journal.receive([dm('2','group','group'),dm('3','guest')], null);
  assert.throws(() => notify('--text','report'), /known DM/);
  assert.throws(() => notify('--scope','group','--text','report'), /known DM/);
  accountStore.saveAccount({ accountId: 'other', token: 'second', baseUrl: 'https://example.invalid' });
  assert.throws(() => notify('--account','other','--scope','owner','--text','report'), /known DM/);
  notify('--account','bot','--scope','owner','--text','report');
  config.dmPolicy = 'disabled';
  await plugin.resumePendingNotifications();
  assert.equal(journal.outbox()[0].state, 'failed');
  assert.equal(journal.read(journal.outbox()[0].id).chunks[0].text, '');
});

test('rejects bad input and splits UTF-8 files on the normal delivery boundary', t => {
  const { stateDir, journal, notify } = setup(t);
  const file = path.join(stateDir, 'notice.txt');
  fs.writeFileSync(file,'好'.repeat(3000));
  assert.throws(() => notify('--text', '   '));
  assert.throws(() => notify('--text','ok','--scope','wrong','--scope','owner'));
  assert.throws(() => notify('--text','ok','--account','../other'));
  assert.throws(() => notify('--title','a','--text','x'.repeat(4000)));
  assert.throws(() => notify('--file',file,'--text','extra'));
  assert.throws(() => notify('--file',stateDir));
  assert.throws(() => notify('--file',file,'--scpoe','oops'));
  assert.equal(journal.outbox().length, 0);
  notify('--file',file);
  const chunks = journal.read(journal.outbox()[0].id).chunks;
  assert.ok(chunks.length > 1 && chunks.every(chunk => Buffer.byteLength(chunk.text) <= 2048));
  assert.equal(chunks.map(c => c.text).join(''),'好'.repeat(3000));
});

test('a -2 waits for a fresh DM from the same peer before dispatch and never replays confirmed chunks', async t => {
  const { journal, plugin, fresh } = setup(t);
  const id = journal.enqueueNotification('owner',['first','second']);
  const calls: string[] = [];
  plugin.client = { sendMessage: async args => {
    calls.push(args.text + '/' + args.contextToken);
    return calls.length === 2 ? {ret:-2} : {ret:0, message_id:'message'};
  } } as any;
  await plugin.resumePendingNotifications();
  assert.equal(journal.outbox()[0].state,'waiting');
  journal.receive([dm('1'),dm('2','another')],null);
  assert.deepEqual(journal.dueNotifications(),[]);
  journal.recover();
  fresh('next');
  const poller = new WeixinPoller({
    plugin: {
      openDeliveryJournal: () => journal,
      resumePendingNotifications: scope => plugin.resumePendingNotifications(scope),
      async pollOnce() { return {events:[dm('3')]}; },
    },
    onEvent(event: ReturnType<typeof dm>) {
      const id = event.metadata.weixin.messageId;
      calls.push('dispatch:' + id);
      if (id === '3') poller.stop();
    },
  });
  await poller.start();
  assert.deepEqual(calls,['first/first','second/first','dispatch:1','dispatch:2','second/next','dispatch:3']);
  assert.equal(journal.read(id).chunks[1].state,'sent');
});

test('uncertain receipts are not retried by the timer and require the owner to resolve', async t => {
  const { notify, plugin, journal } = setup(t);
  notify('--text','check');
  let sends = 0;
  plugin.client = { sendMessage: async () => { sends++; throw new Error('lost receipt'); } } as any;
  await plugin.resumePendingNotifications();
  journal.recover();
  await plugin.resumePendingNotifications();
  const [{ id, state }] = journal.outbox();
  assert.equal(sends,1);
  assert.equal(state,'unknown');
  assert.equal(journal.resolve('someone',id,true),false);
  assert.equal(journal.resolve('owner',id,true),true);
  assert.equal(journal.outbox()[0].state,'delivered');
});

test('local notifications drain during an outstanding long poll', async t => {
  const { journal, plugin, notify } = setup(t);
  journal.recover();
  let release: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const poller = new WeixinPoller({
    plugin: {
      openDeliveryJournal: () => journal,
      resumePendingNotifications: scope => plugin.resumePendingNotifications(scope),
      async pollOnce() {
        notify('--text','during poll');
        await wait;
        return { events: [] };
      },
    },
  });
  plugin.client = { sendMessage: async () => { poller.stop(); release(); return { ret:0 }; } } as any;
  const timeout = setTimeout(() => { poller.stop(); release(); }, 8000);
  try {
    await poller.start();
    assert.equal(journal.outbox()[0].state,'delivered');
  } finally {
    clearTimeout(timeout);
  }
});

test('a room message cannot replace the private notification context', async t => {
  const { plugin, notify, config } = setup(t);
  config.groupPolicy = 'open';
  await plugin.normalizeInboundEvent({ from_user_id: 'owner', room_id: 'room', context_token: 'group-token',
    message_id: 'group-message', item_list: [{ type: 1, text_item: { text: 'group' } }] });
  notify('--text','only for owner');
  const tokens = [];
  plugin.client = { sendMessage: async args => { tokens.push(args.contextToken); return { ret: 0 }; } } as any;
  await plugin.resumePendingNotifications();
  assert.deepEqual(tokens, ['first']);
});

test('three explicit errors stop retries and erase unsent text', async t => {
  const { plugin, notify, journal } = setup(t);
  notify('--text','transient');
  const id = journal.outbox()[0].id;
  plugin.client = { sendMessage: async () => ({ret: -7}) } as any;
  for (let i = 1; i <= 3; i++) {
    await plugin.resumePendingNotifications();
    assert.equal(journal.outbox()[0].state, i < 3 ? 'pending' : 'failed');
    assert.deepEqual(journal.dueNotifications(), []);
    if (i < 3) journal.save(journal.read(id), 'pending');
  }
  assert.equal(journal.read(id).chunks[0].text, '');
});
