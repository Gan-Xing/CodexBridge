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
  assert.match(await service.handle(dm('/cloud result 1','outsider')), /no Cloud access/);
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
