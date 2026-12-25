import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { WeixinCloudSessions } from '../../src/core/weixin_cloud_sessions.js';
import type { CloudTurnOptions } from '../../src/providers/codex/cloud_exec.js';
import type { InboundTextEvent } from '../../src/types/platform.js';

const uuid = '00000000-0000-8000-b000-000000000001';
let message = 0;
function dm(text: string, peer = 'alice'): InboundTextEvent {
  return { platform: 'weixin', externalScopeId: peer, text, locale: 'en',
    metadata: { weixin: { chatType: 'dm', senderId: peer, messageId: String(++message) } } };
}

function setup(t: TestContext, run: (o: CloudTurnOptions) => Promise<{threadId: string; text: string}>) {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), 'bridge-cloud-'));
  let account: string | null = 'login-A';
  const options = { stateDir, weixinAccountId: 'wx-1', allowedScopes: ['alice','bob'],
    getCodexAccountId: () => account, bin: 'codex', cwd: '/project', run, environmentId: 'default-environment' };
  const service = new WeixinCloudSessions(options);
  t.after(() => { service.close(); rmSync(stateDir, {recursive:true,force:true}); });
  return { service, options, setAccount: (value: string | null) => { account = value; } };
}

test('Cloud opt-in uses the specified environment, honors the selected session and returns a saved result', async t => {
  const calls: CloudTurnOptions[] = [];
  const {service, options} = setup(t, async o => {
    calls.push(o); o.onThreadStarted?.(uuid); return {threadId:uuid,text:'answer ' + calls.length};
  });
  assert.equal(await service.handle(dm('before opt-in')), null);
  for (const alias of ['/cloud -h', '/cloud --help']) {
    assert.equal(await service.handle(dm(alias)), await service.handle(dm('/cloud help')));
  }
  assert.match(await service.handle(dm('/cloud new --env env-2 first\nquestion')), /answer 1/);
  assert.equal(calls[0].prompt, 'first\nquestion');
  assert.equal(calls[0].environmentId, 'env-2');
  assert.equal(calls[0].threadId, undefined);
  assert.equal(service.isTurn(dm('followup')), true);
  assert.equal(service.isTurn(dm('/cloud status')), false);
  assert.equal(await service.handle(dm('/models')), null);
  assert.match(await service.handle(dm('/goal start release')), /local thread/);
  assert.match(await service.handle(dm('/usage')), /local thread/);
  assert.equal(await service.handle(dm('/goal -h')), null);
  const followup = dm('followup');
  assert.match(await service.handle(followup), /answer 2/);
  assert.match(await service.handle(followup), /already handled/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].threadId, uuid);
  assert.equal(calls[1].environmentId, undefined);
  assert.match(await service.handle(dm('/cloud result')), /answer 2/);
  assert.match(await service.handle(dm('/cloud status')), new RegExp(uuid));
  assert.match(await service.handle(dm('/cloud local')), /local chat/);
  assert.equal(await service.handle(dm('local text')), null);
  assert.match(await service.handle(dm('/cloud list')), /#1.*completed/);
  assert.match(await service.handle(dm('/cloud open 1')), /Selected Cloud #1/);
  service.close();
  const reopened = new WeixinCloudSessions(options);
  try {
    assert.match(await reopened.handle(dm('another turn')), /answer 3/);
    assert.equal(calls[2].threadId, uuid);
  } finally { reopened.close(); }
});

test('scope, WeChat account and Codex login namespace history; explicit exit unlocks local routing', async t => {
  const {service,setAccount,options} = setup(t, async () => ({threadId:uuid,text:'private result'}));
  assert.match(await service.handle(dm('/cloud new private prompt')), /private result/);
  assert.match(await service.handle(dm('/cloud list', 'bob')), /No Cloud sessions/);
  assert.match(await service.handle(dm('/cloud open 1', 'bob')), /not found/);
  assert.match(await service.handle(dm('/cloud result 1','outsider')), /to sign in to your Codex account/);
  const group = dm('/cloud list'); group.metadata.weixin = {chatType:'group',senderId:'someone'};
  assert.match(await service.handle(group), /direct message/);
  const fake = dm('automated'); fake.metadata.codexbridge = {automationJobId: 'job'};
  assert.equal(await service.handle(fake), null);
  const otherPlatform = dm('/cloud new foo'); otherPlatform.platform = 'telegram';
  assert.equal(await service.handle(otherPlatform),null);
  setAccount('login-B');
  assert.match(await service.handle(dm('intended for cloud')), /account changed/);
  assert.match(await service.handle(dm('/cloud result 1')), /not found/);
  setAccount(null);
  assert.match(await service.handle(dm('still intended for cloud')), /identity is unavailable/);
  assert.match(await service.handle(dm('/cloud exit')), /local chat/);
  assert.equal(await service.handle(dm('local')), null);
  setAccount('login-A'); service.close();
  const otherBot = new WeixinCloudSessions({...options, weixinAccountId:'wx-2'});
  try { assert.match(await otherBot.handle(dm('/cloud list')), /No Cloud sessions/); }
  finally { otherBot.close(); }
});

test('concurrent submissions are blocked while status is live; restarted requests are never submitted again', async t => {
  let started = 0;
  const {service,options} = setup(t, o => {
    started++;
    o.onThreadStarted?.(uuid);
    return new Promise((_,reject) => o.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'),{code:'interrupted'})),{once:true}));
  });
  const request = dm('/cloud new task');
  const waiting = service.handle(request);
  assert.equal(service.isBusy(), true);
  assert.match(await service.handle(dm('/cloud status')), /awaiting Cloud reply/);
  assert.match(await service.handle(dm('/cloud new duplicate')), /already in progress/);
  service.close();
  await waiting;
  assert.equal(started,1);
  const calls: CloudTurnOptions[] = [];
  const recovered = new WeixinCloudSessions({...options, run: async o => {calls.push(o);return {threadId:uuid,text:'new answer'};}});
  try {
    assert.match(await recovered.handle(request), /already handled/);
    assert.match(await recovered.handle(dm('/cloud status 1')), /outcome unknown/);
    assert.match(await recovered.handle(dm('continue')), /last submission did not complete/);
    assert.match(await recovered.handle(dm('/cloud open 1')), /Selected Cloud/);
    assert.match(await recovered.handle(dm('fresh question')), /new answer/);
    assert.equal(calls.length,1);assert.equal(calls[0].prompt,'fresh question');assert.equal(calls[0].threadId,uuid);
  } finally { recovered.close(); }
});

test('queued Cloud messages keep their route while draining and after close', async t => {
  let complete!: (value: {threadId: string; text: string}) => void;
  let submitted = 0;
  let signal: AbortSignal;
  const {service, options} = setup(t, o => {
    submitted++;
    signal = o.signal!;
    o.onThreadStarted?.(uuid);
    return new Promise(resolve => { complete = resolve; });
  });
  const active = service.handle(dm('/cloud new run'));
  service.beginShutdown();
  service.beginShutdown();
  assert.equal(signal!.aborted, true);
  assert.match(await service.handle(dm('queued for cloud')), /was not forwarded/);
  assert.match(await service.handle(dm('/cloud status')), /shutting down/);
  assert.equal(await service.handle(dm('ordinary local text', 'bob')), null);
  assert.equal(await service.handle(dm('/status')), null);
  service.close();
  service.close();
  assert.match(await service.handle(dm('late cloud text')), /was not forwarded/);
  complete({threadId: uuid, text: 'late result'});
  assert.match(await active, /may still be running/);
  assert.equal(submitted, 1);

  const restarted = new WeixinCloudSessions(options);
  try {
    assert.match(await restarted.handle(dm('/cloud status')), /outcome unknown/);
    assert.match(await restarted.handle(dm('/cloud result')), /No successful reply/);
  } finally { restarted.close(); }
});

test('missing UUID, attachments and invalid environment instructions never accidentally submit a second task', async t => {
  const calls: CloudTurnOptions[]=[];
  const {service} = setup(t, async o => {calls.push(o);throw Object.assign(new Error('sensitive stderr'),{code:'environment'});});
  for (const text of ['/cloud new --env','/cloud new --env --foo prompt','/cloud new --env env-id','/cloud new --env ab\u0001c prompt']) {
    assert.match(await service.handle(dm(text)), /environment-id/);
  }
  const media=dm('/cloud new summarize');media.metadata.weixin = {chatType:'dm',senderId:'alice',messageId:'123',attachmentCount:1};
  assert.match(await service.handle(media), /Attachments were not submitted/);
  assert.equal(calls.length,0);
  assert.match(await service.handle(dm('/cloud new run')), /saved Cloud environment/);
  assert.equal(calls[0].environmentId,'default-environment');
  assert.match(await service.handle(dm('/cloud open 1')), /No Cloud UUID/);
  assert.match(await service.handle(dm('please rerun')), /did not complete/);
  assert.match(await service.handle(dm('/cloud result 1')), /No successful reply/);
  assert.equal(calls.length,1);
});

test('a login switch during a Cloud request cannot deliver or attribute a reply to a different account', async t => {
  let started: (id: string) => void;
  let resolve: (reply: {threadId: string; text: string}) => void;
  const {service, setAccount} = setup(t, o => {
    started = o.onThreadStarted;
    return new Promise(done => { resolve = done; });
  });
  const first = service.handle(dm('/cloud new hello'));
  started(uuid);
  setAccount('different-login');
  resolve({threadId:uuid,text:'reply only for original account'});
  assert.doesNotMatch(await first, /reply only for original account/);
  assert.match(await service.handle(dm('/cloud result 1')), /not found/);
  setAccount('login-A');
  assert.match(await service.handle(dm('/cloud result 1')), /reply only for original account/);

  const earlySwitch = service.handle(dm('/cloud new task'));
  setAccount('different-login');
  resolve({threadId:uuid,text:'wrong identity'});
  assert.doesNotMatch(await earlySwitch, /wrong identity/);
  setAccount('login-A');
  assert.match(await service.handle(dm('/cloud result 2')), /No successful reply/);
});

test('bare Cloud new waits across restarts and claims exactly one first text for its original login', async t => {
  const calls: CloudTurnOptions[] = [];
  const { service, options, setAccount } = setup(t, async o => {
    calls.push(o);
    return { threadId: uuid, text: 'answer' };
  });
  const arm = dm('/nc');
  assert.match(service.localStatusHint(dm('/st')), /local chat/);
  assert.equal(service.isTurn(arm), false);
  assert.match(await service.handle(arm), /first text task/);
  assert.match(service.localStatusHint(dm('/status details')), /first Cloud task/);
  assert.match(await service.handle(dm('/st -c')), /first text task/);
  assert.match(await service.handle(dm('/th -c')), /No Cloud sessions/);
  assert.equal(await service.handle(dm('/')), null);
  const file = dm('attachment');
  file.metadata.weixin = { chatType: 'dm', senderId: 'alice', messageId: 'media', attachmentCount: 1 };
  assert.match(await service.handle(file), /Attachments were not submitted/);
  assert.equal(calls.length, 0);
  service.close();
  const reopened = new WeixinCloudSessions(options);
  try {
    setAccount('login-B');
    assert.match(await reopened.handle(dm('sensitive first task')), /account changed/);
    assert.match(reopened.localStatusHint(dm('/st')), /Check the login/);
    assert.doesNotMatch(reopened.localStatusHint(dm('/st')), /#0|#1/);
    setAccount('login-A');
    assert.equal(await reopened.handle(dm('local text', 'bob')), null);
    assert.match(await reopened.handle(dm('late attachment caption')), /expired/);
    assert.equal(calls.length, 0);
    assert.match(await reopened.handle(dm('/cl -x')), /cancelled/);
    const first = dm('--env literal-env\n  first task');
    assert.equal(reopened.isTurn(first), true);
    assert.match(await reopened.handle(first), /Cloud #1/);
    assert.equal(calls[0].environmentId, 'default-environment');
    assert.equal(calls[0].prompt, first.text);
    assert.equal(calls[0].threadId, undefined);
    assert.match(await reopened.handle(first), /already handled/);
    assert.match(await reopened.handle(arm), /already handled/);
    assert.match(reopened.localStatusHint(dm('/st -d')), /Cloud #1/);
    assert.match(await reopened.handle(dm('continue')), /Cloud #1/);
    assert.equal(calls[1].threadId, uuid);
    assert.match(await reopened.handle(dm('/o -l extra')), /on its own/);
    assert.match(await reopened.handle(dm('/o -l')), /local chat/);
    assert.match(await reopened.handle(arm), /already handled/);
    assert.equal(await reopened.handle(dm('back here')), null);
    assert.equal(calls.length, 2);
  } finally { reopened.close(); }
});

test('cloud guards local stop and retry while waiting or selected, including in-flight requests', async t => {
  let reply!: (r: {threadId: string; text: string}) => void;
  let starts = 0;
  let signal: AbortSignal;
  const {service} = setup(t, o => {
    starts++;
    signal = o.signal!;
    return new Promise(done => { reply = done; });
  });
  assert.equal(await service.handle(dm('/sp')), null);
  assert.match(await service.handle(dm('/n -c')), /first text task/);
  assert.match(await service.handle(dm('/sp')), /first text task.*\n.*\/sp -l/);
  assert.match(await service.handle(dm('/retry')), /first text task.*\n.*\/rt -l/);
  assert.equal(await service.handle(dm('/sp -l')), null);
  assert.equal(await service.handle(dm('/retry --local')), null);
  const running = service.handle(dm('execute first task'));
  assert.match(await service.handle(dm('/nc')), /already in progress/);
  assert.match(await service.handle(dm('/sp')), /awaiting Cloud reply/);
  assert.match(await service.handle(dm('/rt')), /awaiting Cloud reply/);
  assert.equal(signal!.aborted, false);
  assert.equal(starts, 1);
  reply({ threadId: uuid, text: 'finished' });
  await running;
  assert.match(await service.handle(dm('/rt')), /completed/);
  assert.equal(starts, 1);
});

test('long and short Cloud verbs preserve option boundaries and leave local selection independent', async t => {
  const calls: CloudTurnOptions[] = [];
  const {service} = setup(t, async o => {
    calls.push(o);
    return {threadId: uuid, text: 'ok'};
  });
  assert.equal(service.prepareLocalSwitch(dm('/n')), null);
  await service.handle(dm('/new --cloud -- --env env words\n  --help'));
  await service.handle(dm('/cl -n -e env2 -- --help\n  -c'));
  assert.deepEqual(calls.map(o => [o.prompt, o.environmentId]), [
    ['--env env words\n  --help', 'default-environment'], ['--help\n  -c', 'env2'],
  ]);
  assert.match(await service.handle(dm('/th -c')), /Cloud #2/);
  assert.equal(await service.handle(dm('/o 2')), null);
  assert.equal(service.localStatusHint(dm('/st -h')), null);
  assert.equal(service.localStatusHint(dm('/st -c')), null);
  const oldChoice = service.prepareLocalSwitch(dm('/o 2'));
  assert.ok(oldChoice);
  assert.match(await service.handle(dm('/o -c 2')), /Selected Cloud #2/);
  assert.equal(oldChoice(), false);
  const nextChoice = service.prepareLocalSwitch(dm('/n'));
  assert.match(await service.handle(dm('/nc')), /first text task/);
  assert.equal(nextChoice?.(), false);
  assert.match(await service.handle(dm('/o -c 99')), /not found/);
  assert.match(service.localStatusHint(dm('/st')), /first Cloud task/);
  const finalChoice = service.prepareLocalSwitch(dm('/o 2'));
  assert.equal(finalChoice?.(), true);
  assert.equal(finalChoice?.(), false);
  assert.match(service.localStatusHint(dm('/st')), /local chat/);
});

test('revoked waiting access and internal events cannot start a Cloud thread or reveal its binding', async t => {
  let starts = 0;
  const {service, options} = setup(t, async () => {starts++;return {threadId: uuid, text:'ok'};});
  await service.handle(dm('/nc'));
  service.close();
  const revoked = new WeixinCloudSessions({...options, allowedScopes: ['bob']});
  try {
    assert.match(await revoked.handle(dm('private')), /to sign in to your Codex account/);
    assert.match(revoked.localStatusHint(dm('/st')), /Check the login and access/);
    const internal = dm('scheduler input');
    internal.metadata.codexbridge = {automationJobId: 'job'};
    assert.equal(await revoked.handle(internal), null);
    assert.equal(revoked.prepareLocalSwitch(internal), null);
    assert.equal(revoked.localStatusHint({...internal, text: '/st'}), null);
    assert.match(await revoked.handle(dm('/o -l')), /local chat/);
    assert.equal(await revoked.handle(dm('local text')), null);
    assert.equal(starts, 0);
  } finally { revoked.close(); }
});

test('redelivered open and exit messages cannot override a later selection, including after restart', async t => {
  const {service, options} = setup(t, async () => ({threadId: uuid, text: 'ready'}));
  await service.handle(dm('/nc first task'));
  const open = dm('/o -c 1');
  assert.match(await service.handle(open), /Selected Cloud/);
  const exit = dm('/open --local');
  assert.match(await service.handle(exit), /Switched to local/);
  assert.match(await service.handle(open), /already handled/);
  assert.match(service.destinationHint(dm('/o 1')), /local chat/);
  await service.handle(dm('/nc'));
  service.close();
  const restarted = new WeixinCloudSessions(options);
  try {
    assert.match(await restarted.handle(exit), /already handled/);
    assert.match(restarted.destinationHint(dm('/n')), /first Cloud task/);
    const localCommand = dm('/o 2');
    assert.equal(restarted.prepareLocalSwitch(localCommand)?.(), true);
    await restarted.handle(dm('/o -c 1'));
    assert.equal(restarted.prepareLocalSwitch(localCommand), null);
    assert.match(restarted.destinationHint(localCommand), /Cloud #1/);
  } finally { restarted.close(); }
});

test('Cloud routing and error text use the current coordinator locale', async t => {
  const {service, options} = setup(t, async () => { throw Object.assign(new Error(), {code:'timeout'}); });
  service.close();
  let locale: string | null = 'zh-CN';
  const localized = new WeixinCloudSessions({...options, locale:'zh-CN', getLocale: () => locale});
  try {
    assert.match(localized.localStatusHint(dm('/st')), /当前文字发往本地/);
    assert.match(await localized.handle(dm('/nc 测试')), /等待云端回复超时/);
    assert.match(await localized.handle(dm('/st -c')), /等待云端回复超时/);
    locale = null;
    assert.match(localized.localStatusHint(dm('/st')), /Your next text goes to Cloud/);
  } finally { localized.close(); }
});

const accountA = {identity: 'login-A', authPath: '/chat-A/auth.json', codexHome: '/chat-A'};
const accountB = {identity: 'login-B', authPath: '/chat-B/auth.json', codexHome: '/chat-B'};
const secondId = '00000000-0000-8000-a000-000000000002';
const thirdId = '00000000-0000-8000-a000-000000000003';

test('account directory reuses existing numbers, pages metadata and resumes imported threads with the DM login', async t => {
  const calls: CloudTurnOptions[] = [];
  const {service, options} = setup(t, async o => {calls.push(o);return {threadId: o.threadId ?? uuid, text:'reply'};});
  await service.handle(dm('/nc local prompt'));
  service.close();
  const queries: (string | null | undefined)[] = [];
  const configured: ConstructorParameters<typeof WeixinCloudSessions>[0] = {...options, allowedScopes: [], resolveAccount: () => accountA, accountDirectory: {
    list: async ({cursor, expectedIdentity, authPath}) => {
      assert.equal(expectedIdentity, accountA.identity);
      assert.equal(authPath, accountA.authPath);
      queries.push(cursor);
      return cursor ? {items:[{threadId: thirdId, title:'Older session'}], nextCursor:null}
        : {items:[{threadId: uuid, title:'Official name'}, {threadId: secondId, title:'Web session'}], nextCursor:'cursor-2'};
    },
  }};
  const directory = new WeixinCloudSessions(configured);
  try {
    assert.match(await directory.handle(dm('/th -c prev')), /first directory page/);
    const first = await directory.handle(dm('/th -c'));
    assert.match(first, /Cloud #1 \*.*Official name/);
    assert.match(first, /Cloud #2.*no turn recorded.*Web session/);
    assert.match(await directory.handle(dm('/cl -ls -nx')), /Cloud #3.*Older session/);
    assert.match(await directory.handle(dm('/th -c next')), /last page/);
    assert.match(await directory.handle(dm('/cloud list prev')), /Cloud #2.*Web session/);
    assert.deepEqual(queries, [null,'cursor-2',null]);
    assert.match(await directory.handle(dm('/st -c 2')), /no turn recorded/);
    assert.match(await directory.handle(dm('/cl -r 2')), /No successful reply/);
    assert.match(directory.destinationHint(dm('route')), /Cloud #1/);
    assert.match(await directory.handle(dm('/o -c 2')), /Selected Cloud #2/);
    assert.equal(calls.length, 1);
    assert.match(await directory.handle(dm('continue web thread')), /reply/);
    assert.equal(calls[1].threadId, secondId);
    assert.equal(calls[1].expectedIdentity, accountA.identity);
    assert.equal(calls[1].authPath, accountA.authPath);
    assert.equal(calls[1].codexHome, accountA.codexHome);
    assert.match(await directory.handle(dm('/st -c 2')), /completed/);
  } finally { directory.close(); }
  const restarted = new WeixinCloudSessions(configured);
  try {
    assert.match(await restarted.handle(dm('/th -c')), /Cloud #2 \*.*Web session/);
    assert.match(await restarted.handle(dm('/cl -r 2')), /reply/);
  } finally { restarted.close(); }
});

test('personal access is per DM and imported metadata stays private after logout or a login change during discovery', async t => {
  const {service, options} = setup(t, async () => ({threadId:uuid,text:'ok'}));
  service.close();
  let alice: typeof accountA | null = accountA;
  let release: (() => void) | null = null;
  let fail = false;
  let block = false;
  const directory = new WeixinCloudSessions({...options, resolveAccount: event => event.externalScopeId === 'alice' ? alice
    : event.externalScopeId === 'outside-allowlist' ? accountB : null, accountDirectory:{
    list: async ({expectedIdentity, authPath}) => {
      if (block) await new Promise<void>(resolve => { release = resolve; });
      if (fail) throw new Error('sensitive provider detail');
      if (authPath === accountB.authPath && expectedIdentity === accountB.identity) {
        return {items:[{threadId:thirdId, title:'B metadata'}],nextCursor:null};
      }
      return {items:[{threadId:secondId, title:'A metadata'}, ...(block ? [{threadId:uuid,title:'Unverified'}] : [])],nextCursor:null};
    },
  }});
  try {
    assert.match(await directory.handle(dm('/th -c')), /A metadata/);
    assert.match(await directory.handle(dm('/th -c', 'outside-allowlist')), /B metadata/);
    assert.match(await directory.handle(dm('/th -c','bob')), /No Cloud sessions/);
    const sourceLess = dm('/th -c');
    sourceLess.metadata.weixin = {chatType:'dm', senderId:'alice'};
    assert.doesNotMatch(await directory.handle(sourceLess), /A metadata/);
    await directory.handle(dm('/o -c 1'));
    fail = true;
    const fallback = await directory.handle(dm('/th -c'));
    assert.match(fallback, /Unable to load.*\nCloud #1 \*.*A metadata/);
    assert.doesNotMatch(fallback, /sensitive provider detail/);
    fail = false;
    block = true;
    const racing = directory.handle(dm('/th -c'));
    assert.match(await directory.handle(dm('/th -c')), /loading/);
    alice = accountB;
    release!();
    assert.match(await racing, /Directory withheld/);
    alice = accountA;
    assert.match(await directory.handle(dm('/st -c 2')), /not found/);
    alice = null; // This DM is in the shared host allowlist under the same Codex identity.
    assert.doesNotMatch(await directory.handle(dm('/th -c')), /A metadata/);
    assert.match(await directory.handle(dm('/o -c 1')), /not found/);
    assert.match(await directory.handle(dm('/cl -r 1')), /not found/);
    assert.match(await directory.handle(dm('continue')), /not found/);
    assert.match(directory.destinationHint(dm('/st')), /paused/);
  } finally { directory.close(); }
});

test('unsupported Cloud flags give upgrade guidance without disclosing raw CLI errors', async t => {
  const { service } = setup(t, async () => { throw Object.assign(new Error('secret-value'), {code:'unsupported_cli'}); });
  const reply = await service.handle(dm('/nc hello'));
  assert.match(reply, /CODEX_REAL_BIN/);
  assert.doesNotMatch(reply, /secret-value/);
});
