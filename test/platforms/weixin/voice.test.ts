import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { encode } from 'silk-wasm';
import { createCodexBridgeRuntime } from '../../../src/runtime/bootstrap.js';
import { attachVoiceReader } from '../../../src/core/weixin_voice.js';
import { OpenAINativeProviderPlugin } from '../../../src/providers/openai_native/plugin.js';
import { WeixinDeliveryJournal, inboundJournalKey } from '../../../src/platforms/weixin/delivery_journal.js';
import { WeixinCloudSessions } from '../../../src/core/weixin_cloud_sessions.js';
import { silkToWav } from '../../../src/platforms/weixin/official/media/silk_transcode.js';
import { voiceFixture } from './voice_fixture.js';

function setup(t: TestContext) {
  const { event, state, dir, cleanup } = voiceFixture(t);
  const turns: any[] = [];
  let thread = 0;
  const client = {
    start: async () => {}, stop: async () => {},
    startThread: async () => ({ threadId: 'thread-' + ++thread, cwd: dir, title: null }),
    readThread: async (threadId: string, includeTurns: boolean) => {
      assert.equal(includeTurns, false);
      return { threadId };
    },
    listModels: async () => [{ model: 'test-model', id: 'test-model', isDefault: true,
      inputModalities: state.audio ? ['text', 'audio'] : ['text'] }],
    startTurn: async (params: any) => {
      turns.push(params);
      if (state.fail) throw new Error('unsupported model test-model /private/path');
      return { outputText: 'heard', threadId: params.threadId, turnId: 'reply', status: 'completed' };
    },
  };
  const provider = new OpenAINativeProviderPlugin({ clientFactory: () => client,
    readAuthState: () => ({ identity: { accountId: state.login, authMode: 'chatgpt' } } as any) });
  const runtime = createCodexBridgeRuntime({
    defaultCwd: dir, locale: 'en', defaultProviderProfileId: 'local', providerPlugins: [provider],
    providerProfiles: [{ id: 'local', providerKind: 'openai-native', displayName: 'Fixture',
      config: { defaultModel: 'test-model' }, createdAt: 0, updatedAt: 0 }],
  });
  const coordinator = runtime.services.bridgeCoordinator;
  const send = async (text?: string, transcript?: string, peer = 'alice', duration = 1000) => {
    const result = await coordinator.handleInboundEvent(await event(text, transcript, peer, duration));
    return result.messages?.map(m => m.text).join('\n') ?? '';
  };
  return { event, state, dir, send, turns, client, coordinator, cleanup };
}

function code(reply: string) {
  assert.match(reply, /test-model/);
  const token = reply.match(/\/vc -ok [0-9a-f]{8}/)?.[0];
  assert.ok(token, reply);
  return token;
}

test('WeChat sends the transcript as plain text once, without fetching a voice file or dispatching a command', async t => {
  const { send, state, turns, dir } = setup(t);
  assert.match(await send('解释这个改动', '解释这个改动'), /heard/);
  await send(undefined, '/allow');
  await send(undefined, '2');
  assert.equal(state.downloads, 0);
  assert.equal(turns.length, 3);
  assert.deepEqual(turns[0].input, [{ type: 'text', text: '解释这个改动', text_elements: [] }]);
  assert.doesNotMatch(turns[1].inputText, /^\s*\//);
  assert.match(turns[1].inputText, /allow/);
  assert.doesNotMatch(turns[2].inputText, /^\s*2\s*$/);
  assert.equal(existsSync(path.join(dir, 'weixin', 'inbound')), false);
});

test('one explicit confirmation sends a bounded WAV via the selected audio model and never stores it for retry', async t => {
  const { send, state, turns, dir, coordinator, event } = setup(t);
  await send('/n');
  const preview = await send(undefined, '');
  assert.doesNotMatch(preview, /http|private|aes_key/);
  const confirm = code(preview);
  assert.match(await send(confirm, undefined, 'bob'), /expired/);
  assert.equal(state.downloads, 0);
  const request = await event(confirm);
  const [a,b] = await Promise.all([coordinator.handleInboundEvent(request),coordinator.handleInboundEvent(request)]);
  assert.match(JSON.stringify([a,b]), /heard/);
  assert.match(await send(confirm), /expired/);
  assert.equal(turns.length, 1);
  assert.equal(state.downloads, 1);
  const audio = turns[0].input.find(x => x.type === 'audio');
  assert.match(audio.url, /^data:audio\/wav;base64,UklGR/);
  assert.equal(Buffer.from(audio.url.split(',')[1], 'base64').length, 48044);
  assert.doesNotMatch(turns[0].inputText, /data:|\.wav|https?:/);
  assert.equal(existsSync(path.join(dir, 'weixin', 'inbound')), false);
  await send('/rt');
  assert.equal(turns.length, 1);
});

test('model, account, cancellation, expiry and a newer voice invalidate the old consent before any download', async t => {
  const { send, state, turns } = setup(t);
  await send('/n');
  const first = code(await send(undefined, ''));
  const other = code(await send(undefined, ''));
  assert.notEqual(first, other);
  assert.match(await send(first), /expired/);
  assert.match(await send('/语音 cancel'), /cancel/i);
  assert.match(await send(other), /expired/);
  const prior = code(await send(undefined, ''));
  await send('/n');
  assert.match(await send(prior), /expired/);
  const changed = code(await send(undefined, ''));
  state.login = 'other-login';
  assert.match(await send(changed), /changed|expired/i);
  assert.doesNotMatch(await send(undefined, ''), /-ok/);
  state.login = 'test-login';
  const token = code(await send(undefined, ''));
  state.audio = false;
  assert.match(await send(token), /audio|changed|expired/i);
  assert.match(await send(undefined, ''), /audio.*text/is);
  state.audio = true;
  const expires = code(await send(undefined, ''));
  const later = Date.now() + 301_000;
  t.mock.method(Date, 'now', () => later);
  assert.match(await send(expires), /expired/);
  assert.equal(state.downloads, 0);
  assert.equal(turns.length, 0);
});

test('a last-moment account switch during reviewer confirmation prevents the audio send', async t => {
  const { send, client, state } = setup(t);
  await send('/n');
  const confirmation = code(await send(undefined, ''));
  let sent = 0;
  client.startTurn = async options => {
    state.login = 'switched';
    options.assertInputCurrent();
    sent++;
    throw new Error('should never send');
  };
  assert.match(await send(confirmation), /expired|changed/i);
  assert.equal(state.downloads, 1);
  assert.equal(sent, 0);
  assert.match(await send(confirmation), /expired/i);
});

test('a missing or changed voice thread never gets a confirmation or downloads the recording', async t => {
  const { send, state, client, turns } = setup(t);
  await send('/n');
  const readThread = client.readThread;
  client.readThread = async () => { throw new Error('thread not loaded: private-id'); };
  const unavailable = await send(undefined, '');
  assert.match(unavailable, /not verify.*\/st.*\/n\b/i);
  assert.doesNotMatch(unavailable, /-ok|private-id/);
  client.readThread = readThread;
  const token = code(await send(undefined, ''));
  client.readThread = async () => ({ threadId: 'another-thread' });
  assert.match(await send(token), /expired|changed|\/n\b/);
  client.readThread = readThread;
  assert.match(await send(token), /expired/i);
  assert.equal(state.downloads, 0);
  assert.equal(turns.length, 0);
});

test('disconnecting the app-server cancels an in-flight voice download and consumes its code', async t => {
  const { client, coordinator, event, send, turns } = setup(t);
  const connection = new AbortController();
  Object.assign(client, { connectionSignal: connection.signal });
  await send('/n');
  const note = await event(undefined, '');
  let aborted = false;
  attachVoiceReader(note.metadata.weixin as object, async signal => {
    connection.abort();
    aborted = signal.aborted;
    signal.throwIfAborted();
    return Buffer.alloc(0);
  });
  const preview = await coordinator.handleInboundEvent(note);
  const confirm = code(preview.messages[0].text);
  assert.match(await send(confirm), /failed|expired|changed/i);
  assert.equal(aborted, true);
  assert.equal(turns.length, 0);
  assert.match(await send(confirm), /expired/i);
});

test('damaged or long WeChat recordings and provider failures never replay as a text prompt', async t => {
  const { state, turns, send } = setup(t);
  await send('/n');
  assert.match(await send(undefined, '', 'alice', 75_000), /60/);
  assert.equal(state.downloads, 0);
  state.data = Buffer.from('not a recording');
  const bad = await send(code(await send(undefined, '')));
  assert.match(bad, /text/);
  assert.equal(turns.length, 0);
  state.data = null;
  state.fail = true;
  const rejected = await send(code(await send(undefined, '')));
  assert.match(rejected, /text/);
  assert.doesNotMatch(rejected, /private|data:|http/);
  assert.equal(turns.length, 1);
  assert.equal(state.downloads, 2);
});

test('SILK validation uses the actual packets and decoded duration even if the message says one second', async () => {
  const one = Buffer.from((await encode(Buffer.alloc(48_000), 24_000)).data);
  const tooLong = Buffer.concat([one, ...Array(60).fill(one.subarray(10))]);
  assert.equal(await silkToWav(tooLong), null);
  assert.equal(await silkToWav(one.subarray(0, -1)), null);
  assert.equal(await silkToWav(Buffer.concat([one, Buffer.from([0,0])])), null);
  assert.equal(await silkToWav(Buffer.alloc(524_289)), null);
  const valid = await silkToWav(one);
  assert.equal(valid?.readUInt32LE(24), 24_000);
  assert.equal(valid?.readUInt32LE(40), 48_000);
});

test('the journal keeps the live reader only in memory, does not replay a new note or restore the reader after restart', async t => {
  const { coordinator, send, state, dir, event, cleanup } = setup(t);
  await send('/n');
  const root = path.join(dir, 'weixin', 'accounts');
  let journal = new WeixinDeliveryJournal(root,'test-bot');
  cleanup.push(() => journal.close());
  const inbound = await event(undefined,'');
  journal.receive([inbound, inbound], 'cursor');
  const [stored] = journal.received();
  assert.equal(journal.received().length, 1);
  assert.doesNotMatch(JSON.stringify(stored), /aes_key|cdn.invalid|full_url/);
  assert.ok(journal.begin(inboundJournalKey(stored)));
  const response = await coordinator.handleInboundEvent(stored);
  journal.finish(inboundJournalKey(stored));
  assert.match(await send(code(response.messages[0].text)), /heard/);
  journal.receive([inbound], 'cursor');
  assert.equal(journal.received().length, 0);
  journal.receive([await event(undefined, '')], 'next');
  journal.close();
  journal = new WeixinDeliveryJournal(root,'test-bot');
  journal.recover();
  const retry = await coordinator.handleInboundEvent(journal.received()[0]);
  assert.doesNotMatch(retry.messages[0].text, /-ok/);
  assert.equal(state.downloads, 1);
});

test('Cloud only receives plain transcripts, never an untranscribed note or its URL', async t => {
  const { event, dir, state, cleanup } = voiceFixture(t);
  const calls: string[] = [];
  const service = new WeixinCloudSessions({ stateDir: dir, cwd: dir, weixinAccountId:'test-bot',
    bin: 'fake', locale:'en', getCodexAccountId: () => 'shared', allowedScopes: ['alice'],
    run: async o => { calls.push(o.prompt); return { threadId: '12345678-1234-4321-8123-000000000001', text:'ok' }; },
  });
  cleanup.push(() => service.close());
  await service.handle(await event('/nc'));
  assert.match(await service.handle(await event(undefined, '')), /transcripts only/);
  await service.handle(await event(undefined, 'continue'));
  assert.deepEqual(calls, ['continue']);
  assert.equal(state.downloads,0);
});
