import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WeixinCloudSessions } from '../../src/core/weixin_cloud_sessions.js';
import type { CloudTurnOptions } from '../../src/providers/codex/cloud_exec.js';
import type { InboundAttachment, InboundTextEvent } from '../../src/types/platform.js';

const threadId = '00000000-0000-8000-b000-000000000001';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAD0lEQVR4nGP4jwQYiOMAANuQL9FuRbCyAAAAAElFTkSuQmCC', 'base64');
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAPTGF2YzYxLjMuMTAwAP/bAEMACAQEBAQEBQUFBQUFBgYGBgYGBgYGBgYGBgcHBwgICAcHBwYGBwcICAgICQkJCAgICAkJCgoKDAwLCw4ODhERFP/EAEwAAQEAAAAAAAAAAAAAAAAAAAAHAQEBAAAAAAAAAAAAAAAAAAAFBxABAAAAAAAAAAAAAAAAAAAAABEBAAAAAAAAAAAAAAAAAAAAAP/AABEIAAQABAMBIgACEQADEQD/2gAMAwEAAhEDEQA/AI4Av4t//9k=', 'base64');
let message = 0;
function dm(text: string, attachments: InboundAttachment[] = [], peer = 'alice', metadata = {}): InboundTextEvent {
  return { platform: 'weixin', externalScopeId: peer, text, locale: 'en', attachments,
    metadata: { weixin: { chatType: 'dm', accountId: 'wx-1', senderId: peer, messageId: String(++message),
      attachmentCount: attachments.length, ...metadata } } };
}
const capabilities = { cloud: true, cloudEnvironment: true, cloudImages: true, cloudResumeImages: true,
  cloudModel: true, cloudEffort: true, cloudResumeEffort: true };
function setup(t: TestContext, overrides: Partial<ConstructorParameters<typeof WeixinCloudSessions>[0]> = {}) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'bridge cloud screenshots '));
  const inbound = path.join(stateDir, 'weixin', 'inbound', 'wx-1');
  mkdirSync(inbound, { recursive: true });
  const calls: CloudTurnOptions[] = [];
  let account: string | null = 'private-identity-A';
  const options = { stateDir, weixinAccountId: 'wx-1', allowedScopes: ['alice', 'bob'],
    getCodexAccountId: () => account, bin: 'codex', cwd: stateDir, environmentId: 'project-A',
    inspectCli: async () => capabilities,
    run: async (o: CloudTurnOptions) => {
      calls.push({ ...o, images: o.images?.map(image => ({ ...image, data: Buffer.from(image.data) })) });
      return { threadId, text: 'received' };
    }, ...overrides };
  const service = new WeixinCloudSessions(options);
  t.after(() => { service.close(); rmSync(stateDir, { recursive: true, force: true, maxRetries: 3 }); });
  const image = (bytes = png): InboundAttachment => {
    const localPath = path.join(inbound, 'media-' + ++message + '.bin');
    writeFileSync(localPath, bytes);
    return { kind: 'image', localPath, mimeType: 'application/octet-stream' };
  };
  const send = (text: string, attachments?: InboundAttachment[], peer?: string) => service.handle(dm(text, attachments, peer));
  return { service, options, calls, image, send, setAccount: (value: string | null) => { account = value; } };
}
function confirmation(reply: string): string {
  assert.match(reply, /\/cl -ok [0-9a-f]{8}\b/u);
  return reply.match(/\/cl -ok [0-9a-f]{8}\b/u)![0];
}

test('a new Cloud screenshot requires explicit consent for the shown account and environment, exactly once', async t => {
  const { service, calls, image, send } = setup(t);
  const shot = image();
  const event = dm('/nc -e env-b Explain\n  this', [shot]);
  const preview = await service.handle(event);
  assert.match(preview, /account/i);
  assert.match(preview, /env-b/);
  assert.match(preview, /1 image/i);
  assert.doesNotMatch(preview, /private-identity-A|media-|\.bin|inbound/);
  const confirm = confirmation(preview);
  assert.match(await service.handle(event), /already handled/);
  assert.equal(confirmation(await send('/st -c')), confirm);
  assert.doesNotMatch(await send(confirm, [], 'bob'), /env-b|received/);
  assert.doesNotMatch(await service.handle(dm(confirm, [], 'alice', { chatType: 'group' })), /env-b|received/);
  assert.doesNotMatch(await service.handle(dm(confirm, [], 'alice', { accountId: 'other-bot' })) ?? '', /env-b|received/);
  assert.doesNotMatch(await send('/cl -ok'), /received/);
  assert.equal(calls.length, 0);
  writeFileSync(shot.localPath, 'replaced after review');
  const consent = dm(confirm);
  assert.equal(service.isTurn(consent), true);
  const [first, replay] = await Promise.all([service.handle(consent), service.handle(consent)]);
  assert.match(first, /received/);
  assert.doesNotMatch(replay, /received/);
  assert.doesNotMatch(await send(confirm), /received/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].environmentId, 'env-b');
  assert.equal(calls[0].threadId, undefined);
  assert.equal(calls[0].prompt, 'Explain\n  this');
  assert.equal(calls[0].images.length, 1);
  assert.equal(calls[0].images[0].format, 'png');
  assert.ok(calls[0].images[0].data.subarray(0, 8).equals(png.subarray(0, 8)));
  assert.equal(readFileSync(shot.localPath, 'utf8'), 'replaced after review');
});

test('image-only WeChat messages and the following text stay together on both new and resumed turns', async t => {
  const { send, calls, image } = setup(t);
  await send('/nc');
  const waiting = await send('', [image()]);
  assert.match(waiting, /prompt/i);
  assert.doesNotMatch(waiting, /-ok/);
  const confirm = confirmation(await send('first task'));
  assert.equal(calls.length, 0);
  await send(confirm);
  assert.equal(calls[0].prompt, 'first task');
  const first = await send('explain error', [image(jpeg)]);
  assert.match(first, /Cloud #1/);
  const second = await send('', [image()]);
  assert.match(second, /2 images/);
  assert.notEqual(confirmation(second), confirmation(first));
  assert.doesNotMatch(await send(confirmation(first)), /received/);
  assert.equal(calls.length, 1);
  await send(confirmation(second).replace('/cl -ok', '/cloud confirm'));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].images.map(i => i.format), ['jpeg', 'png']);
  assert.equal(calls[1].threadId, threadId);
  assert.equal(calls[1].environmentId, undefined);
  assert.equal(calls[1].prompt, 'explain error');
  await send('ordinary follow-up');
  assert.equal(calls[2].images, undefined);
});

test('cancellation, route, account and process changes invalidate consent and never replay screenshots', async t => {
  const { send, service, calls, image, options, setAccount } = setup(t);
  await send('/nc start');
  for (const action of ['/cl -x', '/o -l', '/o -c 1', '/nc']) {
    await send('/o -c 1');
    const confirm = confirmation(await send('one', [image()]));
    await send(action);
    assert.doesNotMatch(await send(confirm), /received/);
  }
  await send('/o -c 1');
  const old = confirmation(await send('private note', [image()]));
  setAccount('private-identity-B');
  assert.doesNotMatch(await send(old), /private note|received/);
  setAccount('private-identity-A');
  assert.doesNotMatch(await send(old), /received/);
  const prior = confirmation(await send('before restart', [image()]));
  service.close();
  const fresh = new WeixinCloudSessions(options);
  try {
    assert.doesNotMatch(await fresh.handle(dm(prior)), /received/);
    assert.doesNotMatch(await fresh.handle(dm('delayed image caption')), /received/);
    assert.equal(calls.length, 1);
    await fresh.handle(dm('/cloud cancel'));
    await fresh.handle(dm('text only'));
    assert.equal(calls.length, 2);
  } finally { fresh.close(); }
  const dir = path.join(options.stateDir, 'weixin', 'cloud');
  for (const name of readdirSync(dir).filter(n => n.startsWith('sessions.sqlite'))) {
    const raw = readFileSync(path.join(dir, name));
    assert.ok(!raw.includes('before restart') && !raw.includes(prior) && !raw.includes(png));
  }
});

test('bad media, missing downloads, too many images and over-budget data do not fall back to a text prompt', async t => {
  const { send, service, image, calls, options } = setup(t);
  await send('/nc');
  const outside = path.join(options.stateDir, 'outside.png');
  writeFileSync(outside, png);
  const invalid = [
    dm('missing', [], 'alice', { attachmentErrors: ['secret-path'] }),
    dm('partial', [image()], 'alice', { attachmentCount: 2 }),
    dm('file', [image(), { ...image(), kind: 'file' }]),
    dm('external', [{ kind: 'image', localPath: outside }]),
    dm('fake png', [image(Buffer.from('not a PNG file'))]),
    dm('animated', [image(Buffer.from('GIF89a'))]),
    dm('too many', Array.from({ length: 5 }, () => image())),
    dm('too large after encoding', [image(Buffer.concat([png.subarray(0, -12), Buffer.alloc(3_000_000), png.subarray(-12)]))]),
  ];
  if (process.platform !== 'win32') {
    const link = image().localPath + '.png';
    symlinkSync(outside, link);
    invalid.push(dm('symlink', [{ kind: 'image', localPath: link }]));
  }
  for (const event of invalid) {
    const result = await service.handle(event);
    assert.match(result, /Attachments were not submitted/);
    assert.doesNotMatch(result, /secret-path|outside\.png|media-|\/cl -ok/);
    assert.doesNotMatch(await send('caption arriving separately'), /received/);
    await send('/cl -x');
  }
  assert.equal(calls.length, 0);
});

test('explicit -i waits for an image, and stale, repeated or altered confirmations never send a new prompt', async t => {
  const { send, service, calls, image } = setup(t);
  const initial = await send('/nc -e team-B -i look here');
  assert.match(initial, /team-B/);
  assert.doesNotMatch(initial, /-ok/);
  assert.equal(calls.length, 0);
  const first = confirmation(await send('', [image()]));
  const edit = confirmation(await send('updated request'));
  assert.notEqual(first, edit);
  for (const message of [first, edit + ' other', edit.replace('-ok', '-ok --')]) {
    assert.doesNotMatch(await send(message), /received/);
  }
  assert.doesNotMatch(await send(edit, [image()]), /received/);
  assert.equal(calls.length, 0);
  await send(edit);
  assert.equal(calls[0].environmentId, 'team-B');
  assert.equal(calls[0].prompt, 'updated request');
  const resuming = await send('/cl -q -i screenshot please');
  assert.match(resuming, /Cloud #1/);
  const final = confirmation(await send('', [image()]));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 301_000);
  assert.match(await send(final), /expired/);
  assert.match(await send('stale caption'), /expired/);
  assert.equal(calls.length, 1);
  assert.equal(service.isBusy(), false);
});

test('changing route or credentials while checking CLI capabilities cannot publish a staged image', async t => {
  let resolve!: (value: typeof capabilities) => void;
  const { service, send, calls, image, setAccount } = setup(t, {
    inspectCli: () => new Promise(done => { resolve = done; }),
  });
  for (const mode of ['local', 'cancel', 'change', 'login', 'close']) {
    const token = confirmation(await send('/nc task', [image()]));
    const submitted = send(token);
    assert.equal(service.isBusy(), true);
    const status = await send('/st -c');
    assert.match(status, /Checking Cloud.*\/cl -x/s);
    assert.doesNotMatch(status, /-ok/);
    if (mode === 'local') await send('/o -l');
    if (mode === 'cancel') await send('/cl -x');
    if (mode === 'change') setAccount('different');
    if (mode === 'login') service.beforeLogin(dm('/lg -c -out'));
    if (mode === 'close') service.close();
    resolve(capabilities);
    assert.doesNotMatch(await submitted, /received/);
    setAccount('private-identity-A');
    assert.equal(service.isBusy(), false);
    assert.equal(calls.length, 0);
  }
});

test('a missing image flag or invalid compressed pixels prevents launch and consumes consent', async t => {
  const { send, image, calls } = setup(t, { inspectCli: async () => ({ ...capabilities, cloudResumeImages: false }) });
  const damaged = Buffer.from(png);
  damaged[damaged.indexOf('IDAT') + 4] = 0;
  const request = confirmation(await send('/nc read', [image(damaged)]));
  assert.match(await send(request), /Attachments were not submitted/);
  assert.match(await send(request), /expired/);
  await send('/nc text');
  const confirm = confirmation(await send('read again', [image()]));
  assert.match(await send(confirm), /CLI lacks/);
  assert.match(await send('a late caption'), /expired/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].prompt, 'text');
});

test('a changed GitHub origin invalidates implicit destination consent without exposing the remote URL', async t => {
  const { send, image, calls, options } = setup(t, { environmentId: undefined });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: options.cwd, stdio: 'pipe' });
  git('init', '--quiet');
  git('remote', 'add', 'origin', 'https://user:local-fixture@github.com/team/first.git');
  const preview = await send('/nc read', [image()]);
  assert.match(preview, /team\/first/);
  assert.doesNotMatch(preview, /local-fixture|https:|github\.com/);
  git('remote', 'set-url', 'origin', 'git@github.com:team/second.git');
  assert.match(await send(confirmation(preview)), /expired/);
  assert.equal(calls.length, 0);
  assert.match(await send('/nc read', [image()]), /team\/second/);
  git('remote', 'set-url', 'origin', 'https://example.invalid/project');
  assert.match(await send('/nc read', [image()]), /Cannot verify/);
  assert.equal(calls.length, 0);
});

test('shared-host uploads pin the exact file login without granting personal model or thread directory access', async t => {
  const delegatedAuthPath = path.join(os.tmpdir(), 'shared-test', 'auth.json');
  const { calls, send, image } = setup(t, { delegatedAuthPath });
  const code = confirmation(await send('/nc image', [image()]));
  assert.match(await send(code), /received/);
  assert.equal(calls[0].expectedIdentity, 'private-identity-A');
  assert.equal(calls[0].authPath, delegatedAuthPath);
  assert.equal(calls[0].codexHome, path.dirname(delegatedAuthPath));
  assert.match(await send('/ms -c'), /\/lg -c/);
  await send('text');
  assert.equal(calls[1].codexHome, undefined);
});

test('even a local status check discards an upload when the host login has changed', async t => {
  const { service, send, image, calls, setAccount } = setup(t);
  const confirm = confirmation(await send('/nc task', [image()]));
  setAccount('B');
  assert.match(service.localStatusHint(dm('/st')), /Check the login/);
  setAccount('private-identity-A');
  assert.match(await send(confirm), /expired/);
  assert.equal(calls.length, 0);
});
