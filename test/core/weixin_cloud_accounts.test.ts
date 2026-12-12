import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { WeixinCloudAccounts } from '../../src/core/weixin_cloud_accounts.js';
import type { InboundTextEvent } from '../../src/types/platform.js';

function saveAuth(home: string, user: string) {
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt', email: user + '@example.invalid',
    tokens: { account_id: 'test-workspace', access_token: 'fixture-access-' + user },
  }));
}

class DeviceClient extends EventEmitter {
  stopped = false;
  requests: string[] = [];
  readonly loginId: string;
  readonly code: string;

  constructor(readonly home: string, sequence: number) {
    super();
    this.loginId = 'login-' + sequence;
    this.code = 'TEST-' + String(sequence).padStart(4, '0');
  }
  async start() {}
  async stop() { this.stopped = true; }
  async request(method: string, params: unknown) {
    this.requests.push(method);
    if (method === 'account/login/cancel') {
      assert.deepEqual(params, { loginId: this.loginId });
      return {};
    }
    assert.equal(method, 'account/login/start');
    assert.deepEqual(params, { type: 'chatgptDeviceCode' });
    return { loginId: this.loginId, userCode: this.code, verificationUrl: 'https://auth.openai.com/codex/device' };
  }
  completed(success = true, loginId = this.loginId) {
    this.emit('notification', { method: 'account/login/completed', params: { loginId, success } });
  }
  signIn(user: string) {
    saveAuth(this.home, user);
    this.completed();
  }
}

function fixture(t: TestContext) {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'weixin-account-auth-'));
  const hostHome = path.join(stateDir, 'host');
  const hostAuthPath = path.join(hostHome, 'auth.json');
  saveAuth(hostHome, 'host');
  const clients: DeviceClient[] = [];
  const services: WeixinCloudAccounts[] = [];
  let message = 0;
  function service(hostPeer: string | null = 'scanner', botId = 'test-bot') {
    const accounts = new WeixinCloudAccounts({
      stateDir, botId, hostPeer, hostAuthPath, bin: 'unused-test-codex',
      createClient: home => {
        const client = new DeviceClient(home, clients.length + 1);
        clients.push(client);
        return client;
      },
    });
    services.push(accounts);
    return accounts;
  }
  function dm(user: string, text = '/lg -c -s'): InboundTextEvent {
    return {
      platform: 'weixin', externalScopeId: user, text, locale: 'en',
      metadata: { weixin: { chatType: 'dm', senderId: user, messageId: String(++message) } },
    };
  }
  t.after(async () => {
    for (const accounts of services) await accounts.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return { service, dm, clients, hostAuthPath };
}

test('unshared DMs sign in independently and repeated starts reuse the pending device flow', async t => {
  const { service, dm, clients } = fixture(t);
  const accounts = service(null);
  const alice = dm('alice', '/lg');
  const [first, repeat] = await Promise.all([accounts.handle(alice), accounts.handle(alice)]);
  assert.equal(clients.length, 1);
  assert.equal(repeat, first);
  assert.ok(first.includes(clients[0].code));
  const bobStart = await accounts.handle(dm('bob', '/lg -c'));
  assert.equal(clients.length, 2);
  assert.ok(bobStart.includes(clients[1].code));
  assert.ok(!bobStart.includes(clients[0].code));
  assert.notEqual(clients[0].home, clients[1].home);

  saveAuth(clients[0].home, 'alice');
  clients[0].completed(true, 'other-login-id');
  assert.equal(accounts.resolveAccount(alice), null);
  clients[0].completed();
  clients[1].signIn('bob');
  for (const [user, client] of [['alice', clients[0]], ['bob', clients[1]]] as const) {
    const status = await accounts.handle(dm(user));
    assert.ok(status.includes(user + '@example.invalid'), status);
    assert.equal(accounts.resolveAccount(dm(user)).codexHome, client.home);
    assert.equal(await accounts.handle(dm(user, '/lg -c')), status);
  }
  assert.equal(clients.length, 2);
  assert.equal(service(null, 'another-bot').resolveAccount(dm('alice')), null);

  await accounts.close();
  const restarted = service(null);
  assert.equal(restarted.resolveAccount(dm('alice')).codexHome, clients[0].home);
  assert.equal(restarted.resolveAccount(dm('bob')).codexHome, clients[1].home);
});

test('the permitted QR scanner can reuse the host and personal logout preserves host credentials', async t => {
  const { service, dm, clients, hostAuthPath } = fixture(t);
  const accounts = service();
  const scanner = dm('scanner');
  const original = readFileSync(hostAuthPath, 'utf8');
  assert.equal(accounts.resolveAccount(scanner).authPath, hostAuthPath);
  assert.match(await accounts.handle(scanner), /host@example\.invalid/);
  assert.equal(accounts.handle(dm('scanner', '/lg list')), null);
  assert.equal(clients.length, 0);
  await accounts.handle(dm('scanner', '/lg -c -out'));
  assert.equal(accounts.resolveAccount(scanner), null);
  assert.equal(accounts.delegatedIdentity(scanner), null);
  assert.equal(readFileSync(hostAuthPath, 'utf8'), original);

  await accounts.handle(dm('scanner', '/lg -c'));
  clients[0].signIn('private');
  assert.match(await accounts.handle(scanner), /private@example\.invalid/);
  await accounts.handle(dm('scanner', '/lg -c -out'));
  clients[0].signIn('stale');
  await accounts.handle(scanner);
  assert.equal(accounts.resolveAccount(scanner), null);
  assert.equal(readFileSync(hostAuthPath, 'utf8'), original);
  await accounts.close();
  assert.equal(service().resolveAccount(scanner), null);
});

test('cancel, failed login, and shutdown fence off late completion and credential writes', async t => {
  const { service, dm, clients } = fixture(t);
  let accounts = service();
  await accounts.handle(dm('alice', '/lg -c'));
  const cancelled = clients[0];
  await accounts.handle(dm('alice', '/cl -lg -x'));
  assert.ok(cancelled.requests.includes('account/login/cancel'));
  assert.ok(cancelled.stopped);
  await accounts.handle(dm('alice', '/lg -c'));
  const failed = clients[1];
  assert.notEqual(failed.home, cancelled.home);
  cancelled.signIn('obsolete');
  saveAuth(failed.home, 'failed');
  failed.completed(false);
  await accounts.handle(dm('alice'));
  assert.equal(accounts.resolveAccount(dm('alice')), null);
  await accounts.handle(dm('alice', '/lg -c'));
  const interrupted = clients[2];
  assert.notEqual(interrupted.home, failed.home);
  await accounts.close();
  cancelled.signIn('obsolete');
  failed.signIn('failed');
  interrupted.signIn('after-shutdown');

  accounts = service();
  assert.equal(accounts.resolveAccount(dm('alice')), null);
  assert.equal(accounts.delegatedIdentity(dm('alice')), null);
  const newPrompt = await accounts.handle(dm('alice', '/lg -c'));
  assert.ok(newPrompt.includes(clients[3].code));
  clients[3].signIn('fresh');
  assert.match(await accounts.handle(dm('alice')), /fresh@example\.invalid/);
  assert.equal(accounts.resolveAccount(dm('alice')).codexHome, clients[3].home);
});

test('a device timeout or a success notification without credentials cannot activate the old home', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { service, dm, clients } = fixture(t);
  const accounts = service();
  await accounts.handle(dm('alice', '/lg -c'));
  t.mock.timers.tick(15 * 60_000);
  await accounts.handle(dm('alice'));
  assert.ok(clients[0].requests.includes('account/login/cancel'));
  clients[0].signIn('expired');
  await accounts.handle(dm('alice'));
  assert.equal(accounts.resolveAccount(dm('alice')), null);

  await accounts.handle(dm('alice', '/lg -c'));
  clients[1].completed(true);
  await accounts.handle(dm('alice'));
  assert.ok(clients[1].stopped);
  saveAuth(clients[1].home, 'unconfirmed');
  assert.equal(accounts.resolveAccount(dm('alice')), null);
});

test('missing or unreadable personal credentials fail closed after restart', async t => {
  const { service, dm, clients, hostAuthPath } = fixture(t);
  const accounts = service();
  await accounts.handle(dm('scanner', '/lg -c -out'));
  await accounts.handle(dm('scanner', '/lg -c'));
  clients[0].signIn('personal');
  await accounts.handle(dm('scanner'));
  const authPath = accounts.resolveAccount(dm('scanner')).authPath;
  await accounts.close();
  const restarted = service();
  assert.equal(restarted.resolveAccount(dm('scanner')).authPath, authPath);
  writeFileSync(authPath, '{');
  assert.equal(restarted.resolveAccount(dm('scanner')), null);
  rmSync(authPath);
  assert.equal(restarted.resolveAccount(dm('scanner')), null);
  assert.equal(restarted.delegatedIdentity(dm('scanner')), null);
  assert.ok(existsSync(hostAuthPath));
});

test('group, spoofed, and synthetic events cannot fall through to the host account pool', async t => {
  const { service, dm, clients } = fixture(t);
  const accounts = service();
  const event = dm('scanner', '/lg list');
  const metadata = event.metadata;
  const invalid: InboundTextEvent[] = [
    { ...event, metadata: { weixin: { chatType: 'group', senderId: 'scanner', messageId: 'g' } } },
    { ...event, metadata: { weixin: { chatType: 'dm', senderId: 'other-user', messageId: 's' } } },
    { ...event, metadata: { weixin: { chatType: 'dm', senderId: 'scanner' } } },
    { ...event, metadata: { ...metadata, codexbridge: { automation: true } } },
    { ...event, platform: 'telegram' },
  ];
  for (const invalidEvent of invalid) {
    const response = await accounts.handle(invalidEvent);
    assert.match(response, /direct message/);
    assert.doesNotMatch(response, /host@example\.invalid/);
    assert.equal(accounts.resolveAccount(invalidEvent), null);
    assert.equal(accounts.delegatedIdentity(invalidEvent), null);
  }
  assert.doesNotMatch(await accounts.handle(dm('other-user', '/lg list')), /host@example\.invalid/);
  assert.equal(clients.length, 0);
});
