import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WeixinCloudSessions } from '../../../src/core/weixin_cloud_sessions.js';
import { WeixinAccountStore } from '../../../src/platforms/weixin/account_store.js';
import { loadWeixinConfig } from '../../../src/platforms/weixin/config.js';
import { WeixinPlatformPlugin } from '../../../src/platforms/weixin/plugin.js';
import { inboundJournalKey } from '../../../src/platforms/weixin/delivery_journal.js';
import { WeixinBridgeRuntime } from '../../../src/runtime/weixin_bridge_runtime.js';
import { inspectCloudExec } from '../../../src/providers/codex/cli_capabilities.js';
import { directCodexCommand } from '../../../src/providers/codex/cli_command.js';
import { runCloudTurn } from '../../../src/providers/codex/cloud_exec.js';
import { checkCloudImageBudget, cleanCloudImageFiles } from '../../../src/providers/codex/cloud_images.js';
import { cloudLoginEnv } from '../../../src/providers/codex/cloud_identity.js';

const image = { format: 'png' as const, data: Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAD0lEQVR4nGP4jwQYiOMAANuQL9FuRbCyAAAAAElFTkSuQmCC', 'base64') };
const threadId = '88888888-4444-4222-8111-111111111111';
const success = [
  { type: 'thread.started', thread_id: threadId },
  { type: 'item.completed', item: { type: 'agent_message', text: 'done' } },
  { type: 'turn.completed' },
].map(event => JSON.stringify(event)).join('\n');

function setup(t: TestContext) {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'wx cloud files '));
  const bin = path.join(cwd, 'fake.cjs');
  const imageRoot = path.join(cwd, 'weixin', 'cloud', 'uploads');
  const log = path.join(cwd, 'calls');
  cleanCloudImageFiles(imageRoot);
  const cleanup: Array<() => Promise<void>> = [];
  t.after(async () => {
    for (const close of cleanup) await close();
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const callLog = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(row => JSON.parse(row)) : [];
  return { cwd, bin, imageRoot, callLog, cleanup };
}

function install(bin: string, end = 'console.log(' + JSON.stringify(success) + ');') {
  writeFileSync(bin, [
    'const fs = require("node:fs"); const args = process.argv.slice(2);',
    'if (args.at(-1) === "--help") { console.log("resume --cloud --env --json\\n -i, --image <FILE>\\n -m, --model <MODEL>\\n --effort <LEVEL>");process.exit(0); }',
    'const prompt = fs.readFileSync(0, "utf8");',
    'const files = args.filter((arg, i) => args[i-1] === "--image").map(file => ({',
    '  signature: fs.readFileSync(file).subarray(0, 8).toString("hex"), file, mode: fs.statSync(file).mode & 0o777,',
    '}));',
    'fs.appendFileSync("calls", JSON.stringify({ args, prompt, files }) + "\\n");',
    end,
  ].join('\n'));
}

test('WeChat image download → Cloud consent → CLI stdin/argv → cleanup, on a new and resumed session', async t => {
  const { cwd, bin, imageRoot, callLog, cleanup } = setup(t);
  install(bin);
  const store = new WeixinAccountStore({ rootDir: path.join(cwd, 'weixin', 'accounts') });
  const config = loadWeixinConfig({ stateDir: cwd, accountStore: store, env: {
    WEIXIN_ACCOUNT_ID: 'wxbot', WEIXIN_TOKEN: 'test', WEIXIN_ALLOWED_USERS: 'alice',
  } });
  const plugin = new WeixinPlatformPlugin({ accountStore: store, config });
  const journal = plugin.openDeliveryJournal();
  cleanup.push(async () => journal.close());
  const sent: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(String(url), 'https://cdn.invalid/shot');
    return new Response(image.data);
  });
  t.mock.method(plugin, 'sendTyping', async () => {});
  t.mock.method(plugin, 'sendText', async ({ content }) => {
    sent.push(content);
    return { success: true, deliveredCount: 1, deliveredText: content, failedIndex: null, failedText: '', error: '' };
  });
  const sessions = new WeixinCloudSessions({ stateDir: cwd, weixinAccountId: 'wxbot', allowedScopes: ['alice'],
    getCodexAccountId: () => 'shared', cwd, bin, locale: 'en' });
  const runtime = new WeixinBridgeRuntime({
    platformPlugin: plugin, cloudSessions: sessions, locale: 'en',
    cloudAccounts: { handle: event => event.text === '/lg -c -out' ? Promise.resolve('signed out') : null },
    bridgeCoordinator: { handleInboundEvent: async () => assert.fail('must never dispatch a Cloud attachment locally') },
  });
  cleanup.push(async () => { await runtime.waitForIdle(); sessions.close(); });
  let order = 0;
  const send = async (text: string, images = 0, missing = false) => {
    const event = await plugin.normalizeInboundEvent({
      from_user_id: 'alice', to_user_id: 'wxbot', msg_type: 0, message_id: 'id-' + ++order,
      item_list: [
        ...Array.from({ length: images }, () => ({ type: 2, image_item: { media: missing ? {} : { full_url: 'https://cdn.invalid/shot' } } })),
        ...(text ? [{ type: 1, text_item: { text } }] : []),
      ],
    });
    assert.ok(event);
    journal.receive([event], String(order));
    const [queued] = journal.received();
    assert.ok(journal.begin(inboundJournalKey(queued)));
    const response = await runtime.dispatchInboundEvent(queued);
    await response?.completion;
    journal.finish(inboundJournalKey(queued));
    return sent.at(-1);
  };
  const code = (reply: string) => {
    assert.match(reply, /\/cl -ok [0-9a-f]{8}/);
    return reply.match(/\/cl -ok [0-9a-f]{8}/)[0];
  };
  await send('/nc -e env-2 -i');
  await send('', 2);
  assert.deepEqual(readdirSync(path.join(cwd, 'weixin', 'inbound', 'wxbot')), []);
  const token = code(await send('analyze\n  --keep indentation'));
  assert.deepEqual(callLog(), []);
  assert.deepEqual(readdirSync(imageRoot), []);
  assert.match(await send(token), /done/);
  assert.match(await send(code(await send('follow-up', 1))), /done/);
  const calls = callLog();
  assert.deepEqual(calls.map(c => c.prompt), ['analyze\n  --keep indentation', 'follow-up']);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.files.length, 2 - index);
    assert.deepEqual(call.args, ['exec', '--cloud', '--json',
      ...(index ? ['resume', threadId] : ['--env', 'env-2']),
      ...call.files.flatMap(({ file }) => ['--image', file]), '--', '-']);
    for (const { file, mode, signature } of call.files) {
      assert.equal(path.dirname(path.dirname(file)), imageRoot);
      assert.equal(signature, '89504e470d0a1a0a');
      if (process.platform !== 'win32') assert.equal(mode, 0o600);
      assert.equal(existsSync(file), false);
    }
  }
  assert.match(await send('caption', 1, true), /Attachments were not submitted/);
  assert.match(await send('late caption'), /expired/);
  const stale = code(await send('a private task', 1));
  await send('/lg -c -out');
  assert.match(await send(stale), /expired/);
  assert.equal(callLog().length, 2);
});

test('image staging is cleaned on CLI failure, abort, bad inputs and recovery after abrupt exit', async t => {
  const { cwd, bin, imageRoot } = setup(t);
  const options = { cwd, bin, imageRoot, prompt: 'hello', images: [image] };
  install(bin, 'process.exitCode = 1; console.error("private diagnostics");');
  await assert.rejects(runCloudTurn(options), { code: 'failed' });
  assert.deepEqual(readdirSync(imageRoot), []);
  install(bin, 'console.log(' + JSON.stringify(success.split('\n')[0]) + ');setInterval(()=>{},5000);');
  const controller = new AbortController();
  let duringTurn: string[];
  await assert.rejects(runCloudTurn({ ...options, signal: controller.signal,
    onThreadStarted: () => {
      duringTurn = readdirSync(imageRoot);
      controller.abort();
    } }), { code: 'interrupted' });
  assert.deepEqual(duringTurn, []);
  assert.deepEqual(readdirSync(imageRoot), []);
  await assert.rejects(runCloudTurn({ ...options, images: [image, { ...image, format: 'jpeg' }] }), { code: 'image' });
  assert.deepEqual(readdirSync(imageRoot), []);
  const stale = mkdtempSync(path.join(imageRoot, 'turn-'));
  writeFileSync(path.join(stale, '0.png'), image.data);
  mkdirSync(path.join(imageRoot, 'other'));
  cleanCloudImageFiles(imageRoot);
  assert.deepEqual(readdirSync(imageRoot), ['other']);
});

test('image budget includes data URL prefixes, base64 padding and UTF-8 prompt bytes across all screenshots', () => {
  const large = { ...image, data: Buffer.alloc(1_461_000) };
  checkCloudImageBudget([large, large], 'good');
  assert.throws(() => checkCloudImageBudget([large, large], '图'.repeat(12_000)), { code: 'image_limit' });
  assert.throws(() => checkCloudImageBudget([large, large, { ...image, data: Buffer.alloc(31_000) }], ''), { code: 'image_limit' });
  assert.throws(() => checkCloudImageBudget(Array(5).fill(image), ''), { code: 'image_limit' });
});

// Optional real binary test. The wrapper has no login, keyring, API keys or
// user configuration. Stop at the CLI's login check, before any Cloud turn.
const realBin = process.env.CODEXBRIDGE_TEST_CODEX_BIN;
test('installed CLI parses new and resumed Cloud images in an empty, isolated login', { skip: !realBin }, async t => {
  assert.ok(path.isAbsolute(realBin));
  const { cwd, bin, imageRoot } = setup(t);
  const home = path.join(cwd, 'empty-home');
  mkdirSync(home, { mode: 0o700 });
  execFileSync('git', ['init', '--quiet'], { cwd });
  const command = directCodexCommand(realBin, ['exec', '-c', 'cli_auth_credentials_store="file"']);
  const env = cloudLoginEnv(home, { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: home, TMP: home });
  writeFileSync(bin, [
    'const {spawnSync} = require("node:child_process");',
    'const cli = ' + JSON.stringify(command) + ';',
    'const proc = spawnSync(cli.bin, [...cli.args, ...process.argv.slice(3)], {',
    '  timeout: 12000, stdio: "inherit", env: ' + JSON.stringify(env) + ' });',
    'process.exitCode = proc.status ?? 1;',
  ].join('\n'));
  const flags = await inspectCloudExec(realBin);
  const base = { bin, cwd, prompt: 'offline fixture', imageRoot, images: [image, image], timeoutMs: 16_000 };
  for (const target of [{ environmentId: 'test-only' }, { threadId }]) {
    const imagesSupported = target.threadId ? flags.cloudResumeImages : flags.cloudImages;
    await assert.rejects(runCloudTurn({ ...base, ...target }), { code: imagesSupported ? 'auth' : 'unsupported_cli' });
    assert.deepEqual(readdirSync(imageRoot), []);
    if (!flags.cloud) continue;
    const advanced = target.threadId ? flags.cloudResumeEffort : (flags.cloudModel && flags.cloudEffort);
    if (advanced) {
      await assert.rejects(runCloudTurn({ ...base, ...target, effort: 'high',
        ...(target.threadId ? {} : { model: 'example-model' }) }), { code: 'auth' });
      assert.deepEqual(readdirSync(imageRoot), []);
    }
  }
  assert.equal(existsSync(path.join(home, 'auth.json')), false);
});
