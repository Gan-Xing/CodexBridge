import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseBridgeCommand } from '../../src/core/command_parser.js';
import { WeixinCloudSessions } from '../../src/core/weixin_cloud_sessions.js';
import type { CloudTurnOptions } from '../../src/providers/codex/cloud_exec.js';
import type { CloudModel } from '../../src/providers/codex/cloud_models.js';
import type { InboundTextEvent } from '../../src/types/platform.js';

const first = '12345678-1234-4321-8123-000000000001';
const second = '12345678-1234-4321-8123-000000000002';
const catalog: CloudModel[] = [
  { model: 'example-A', efforts: ['low', 'high'], isDefault: true, images: true },
  { model: 'example-B', efforts: ['medium'], isDefault: false, images: false },
];
const flags = { cloud: true, cloudEnvironment: true, cloudModel: true, cloudEffort: true,
  cloudResumeEffort: true, cloudImages: true, cloudResumeImages: true };
let seq = 0;

function dm(text: string, peer = 'alice'): InboundTextEvent {
  return { platform: 'weixin', externalScopeId: peer, text, locale: 'en',
    metadata: { weixin: { accountId: 'wx', senderId: peer, chatType: 'dm', messageId: String(++seq) } } };
}

function fixture(t: TestContext) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'bridge-cloud-models-'));
  let identity = 'account-A';
  const calls: CloudTurnOptions[] = [];
  const threadSettings = new Map<string, { model: string; effort: string }>();
  const capabilities = { ...flags };
  const reads: string[] = [];
  const directory = {
    list: async () => ({ items: [], nextCursor: null }),
    async models({ expectedIdentity, authPath }: { expectedIdentity: string; authPath: string }) {
      assert.equal(authPath, path.join(stateDir, expectedIdentity, 'auth.json'));
      reads.push('catalog-' + expectedIdentity);
      return expectedIdentity === 'account-A' ? catalog : [catalog[1]];
    },
    async settings({ threadId, expectedIdentity }: { threadId: string; expectedIdentity: string }) {
      reads.push(threadId + '-' + expectedIdentity);
      return threadSettings.get(threadId);
    },
  };
  const service = new WeixinCloudSessions({
    stateDir, weixinAccountId: 'wx', allowedScopes: ['legacy'], getCodexAccountId: () => 'host',
    resolveAccount(event) {
      if (event.externalScopeId === 'legacy') return null;
      const id = event.externalScopeId === 'bob' ? 'account-B' : identity;
      return { identity: id, codexHome: path.join(stateDir, id), authPath: path.join(stateDir, id, 'auth.json') };
    },
    accountDirectory: directory, cwd: stateDir, bin: 'test', inspectCli: async () => capabilities,
    run: async options => {
      calls.push(options);
      const id = options.threadId || (options.environmentId === 'env-b' ? second : first);
      const saved = threadSettings.get(id);
      threadSettings.set(id, {
        model: options.model ?? saved?.model ?? 'example-A',
        effort: options.effort ?? saved?.effort ?? 'low',
      });
      return { threadId: id, text: 'task completed' };
    },
  });
  t.after(() => { service.close(); rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 }); });
  const send = (text: string, peer?: string) => service.handle(dm(text, peer));
  return { stateDir, service, send, directory, calls, reads, capabilities, threadSettings,
    switchTo: (id: string) => { identity = id; } };
}

test('Cloud flags only consume the command prefix and canonical aliases round-trip', () => {
  const text = 'review --model local\n  --effort keep\n';
  const parsed = parseBridgeCommand('/nc -r high -m example-A -e project -i ' + text);
  assert.equal(parsed.cloudModel, 'example-A');
  assert.equal(parsed.cloudEffort, 'high');
  assert.equal(parsed.imageRequested, true);
  assert.equal(parsed.environmentId, 'project');
  assert.equal(parsed.bodyText, text);
  assert.deepEqual(parsed, parseBridgeCommand('/cloud new --effort high --model example-A --env project --image ' + text));
  assert.deepEqual(parsed, parseBridgeCommand(parsed.raw));
  assert.deepEqual(parseBridgeCommand('/ms -c'), parseBridgeCommand('/cloud models'));
  assert.deepEqual(parseBridgeCommand('/m -c'), parseBridgeCommand('/cloud model'));
  assert.equal(parseBridgeCommand('/ms -c', { weixin: false }).name, 'models');
  assert.equal(parseBridgeCommand('/cl -q -- -r high say hi').bodyText, '-r high say hi');
});

test('model catalog is scoped to the DM login and saved thread settings are read without a turn', async t => {
  const { send, calls, reads } = fixture(t);
  assert.equal(await send('/models'), null);
  assert.equal(await send('/model example-B'), null);
  assert.match(await send('/ms -c'), /example-A.*low.*high/s);
  assert.doesNotMatch(await send('/cloud models', 'bob'), /example-A/);
  assert.match(await send('/ms -c', 'legacy'), /\/lg -c/);
  assert.match(await send('/m -c'), /\/o -c/);
  assert.equal(calls.length, 0);
  assert.deepEqual(reads, ['catalog-account-A', 'catalog-account-B']);
  await send('/nc hello');
  assert.match(await send('/m -c'), /Cloud #1.*example-A.*low/s);
  assert.equal(calls.length, 1);
  assert.equal(await send('/m default'), null);
});

test('new model and resume effort are checked and saved per remote thread, with no inherited bridge overrides', async t => {
  const { send, calls, service, threadSettings, switchTo } = fixture(t);
  const request = dm('/nc -m example-A -r low -e env-a Check\n  source');
  assert.match(await service.handle(request), /Cloud #1.*example-A.*low.*task completed/s);
  assert.match(await service.handle(request), /already handled/);
  assert.match(await send('/cl -q -r high test'), /high.*task completed/s);
  assert.match(await send('/m -c'), /high/);
  await send('ordinary follow-up');
  await send('/nc -e env-b --model example-B --effort medium B');
  assert.match(await send('/m -c'), /example-B.*medium/s);
  await send('/o -c 1');
  assert.match(await send('/m -c'), /example-A.*high/s);
  switchTo('account-B');
  assert.doesNotMatch(await send('/m -c'), /example-A/);
  assert.doesNotMatch(await send('/nc -m example-A not visible'), /task completed/);
  assert.deepEqual(calls.map(o => [o.environmentId, o.threadId, o.model, o.effort, o.prompt]), [
    ['env-a', undefined, 'example-A', 'low', 'Check\n  source'],
    [undefined, first, undefined, 'high', 'test'],
    [undefined, first, undefined, undefined, 'ordinary follow-up'],
    ['env-b', undefined, 'example-B', 'medium', 'B'],
  ]);
  assert.equal(threadSettings.get(first).effort, 'high');
});

test('malformed, incompatible or unsupported options never launch or consume a session number', async t => {
  const { send, calls, capabilities, directory } = fixture(t);
  assert.match(await send('/cl -q -e env-b work'), /\/nc -e/);
  assert.match(await send('/nc -e env-a -e env-b work'), /\/nc -e/);
  assert.match(await send('/nc -i --image work'), /-i once/);
  for (const cmd of ['/nc -m', '/nc -m -r low hi', '/nc --model=example-A task', '/nc -m a;a test',
    '/nc -m example-A -m example-B test', '/nc -r high new', '/nc -m example-A', '/nc -m example-A -r medium unsupported',
    '/nc -m nonexistent test', '/nc --effort -m example-A test', '/nc -m example-A -r low -r high test']) {
    assert.doesNotMatch(await send(cmd), /task completed|first text task/, cmd);
  }
  capabilities.cloudModel = false;
  assert.match(await send('/nc -m example-A no'), /CLI/);
  capabilities.cloudModel = true;
  capabilities.cloudEffort = false;
  assert.match(await send('/nc -m example-A -r low no'), /CLI/);
  capabilities.cloudEffort = true;
  assert.equal(calls.length, 0);
  assert.match(await send('/nc hello'), /Cloud #1/);
  assert.match(await send('/cl -q -m example-B test'), /new Cloud/i);
  assert.match(await send('/cl -q --effort medium test'), /low.*high/);
  capabilities.cloudResumeEffort = false;
  assert.match(await send('/cl -q -r high test'), /CLI/);
  capabilities.cloudResumeEffort = true;
  directory.settings = async () => { throw new Error('raw credential information'); };
  assert.doesNotMatch(await send('/cl -q -r high test'), /task completed|raw credential/);
  directory.models = async () => { throw new Error('secret'); };
  assert.doesNotMatch(await send('/nc -m example-A test'), /task completed|secret/);
  assert.equal(calls.length, 1);
  await send('/cl -q -- --model example-B');
  assert.equal(calls[1].prompt, '--model example-B');
});

test('a delayed catalog or settings lookup cannot launch work after a login or route change', { timeout: 5000 }, async t => {
  const { calls, send, directory, switchTo } = fixture(t);
  await send('/nc initial');
  for (const change of ['login', 'route', 'read']) {
    let resolve!: (models: CloudModel[]) => void;
    let notify!: () => void;
    const started = new Promise<void>(done => { notify = done; });
    directory.models = () => new Promise(done => { resolve = done; notify(); });
    const pending = send(change === 'read' ? '/ms -c' : '/cl -q -r high text');
    await Promise.race([started, pending.then(() => assert.fail('expected catalog lookup'))]);
    if (change === 'route') await send('/o -l');
    else switchTo('account-B');
    resolve(catalog);
    assert.doesNotMatch(await pending, /task completed|example-A/);
    switchTo('account-A');
    assert.equal(calls.length, 1);
  }
});

test('selecting a local session while a first Cloud task checks the model keeps the chat local', async t => {
  const { calls, send, service, directory } = fixture(t);
  let status: string | null = null;
  directory.models = async () => {
    status = await send('/st -c');
    service.prepareLocalSwitch(dm('/n'))?.();
    return catalog;
  };
  const result = await send('/nc -m example-A work');
  assert.equal(calls.length, 0);
  assert.match(result, /No task sent/);
  assert.match(status, /Checking Cloud/);
  assert.doesNotMatch(status, /-ok|-x/);
  assert.equal(await send('local'), null);
  assert.equal(service.isBusy(), false);
});

test('screenshots pin their model settings and cannot be sent to a text-only model', async t => {
  const { stateDir, service, send, calls } = fixture(t);
  const folder = path.join(stateDir, 'weixin', 'inbound', 'wx');
  mkdirSync(folder, { recursive: true });
  const localPath = path.join(folder, 'image.bin');
  writeFileSync(localPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAD0lEQVR4nGP4jwQYiOMAANuQL9FuRbCyAAAAAElFTkSuQmCC', 'base64'));
  const upload = async (cmd: string) => {
    await send(cmd);
    const preview = await service.handle({ ...dm('screen'), attachments: [{ kind: 'image', localPath }] });
    const code = preview.match(/\/cl -ok [a-f0-9]{8}/)?.[0];
    assert.ok(code);
    return { preview, code };
  };
  const a = await upload('/nc -e env-a -m example-A -r high -i');
  assert.match(a.preview, /env-a.*example-A.*high/s);
  assert.match(await send(a.code), /task completed/);
  assert.equal(calls[0].model, 'example-A');
  assert.equal(calls[0].effort, 'high');
  assert.equal(calls[0].images.length, 1);
  const b = await upload('/cl -q -i -r low');
  assert.match(await send(b.code), /task completed/);
  assert.equal(calls[1].threadId, first);
  assert.equal(calls[1].model, undefined);
  assert.equal(calls[1].effort, 'low');
  const c = await upload('/nc -i -m example-B -e env-b');
  assert.match(await send(c.code), /text only/);
  assert.equal(calls.length, 2);
  await send('/nc -e env-b -m example-B new');
  const d = await upload('/cl -q -i');
  assert.match(await send(d.code), /text only/);
  assert.equal(calls.length, 3);
});

test('post-turn settings are read from the returned UUID, reported honestly and never resubmitted', async t => {
  const { send, directory, calls, switchTo, service } = fixture(t);
  directory.settings = async () => ({ model: 'example-B', effort: 'medium' });
  assert.match(await send('/nc -m example-A -r high hello'), /differ.*example-B.*medium.*task completed/s);
  directory.settings = async () => { throw new Error('private diagnostic'); };
  const request = dm('/nc -m example-A next');
  assert.match(await service.handle(request), /Verify.*\/m -c.*task completed/s);
  assert.match(await service.handle(request), /already handled/);
  assert.match(await send('/cl -r'), /task completed/);
  directory.settings = async () => {
    switchTo('account-B');
    return { model: 'example-A', effort: 'high' };
  };
  assert.doesNotMatch(await send('/nc -m example-A last'), /example-A|task completed/);
  assert.equal(calls.length, 3);
  switchTo('account-A');
  assert.match(await send('/cl -r 3'), /task completed/);
});
