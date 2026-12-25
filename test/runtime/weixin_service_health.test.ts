import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CodexNativeApiServer } from '../../packages/codex-native-api/src/native_api_server.js';
import { CodexAppClient } from '../../src/providers/codex/app_client.js';
import { readHealthSnapshot, WeixinServiceHealth, type LiveCodexClient } from '../../src/runtime/weixin_service_health.js';

function makeClient(version: string, models = ['active']) {
  return {
    runningVersion: version, stopped: false, starts: 0, checks: 0,
    isConnected() { return !this.stopped; },
    async start() { this.starts++; },
    async listModels() { this.checks++; return models; },
    async stop() { this.stopped = true; },
  };
}

function fixture(t: { after: Function }, models?: string[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-health-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = makeClient('1.0.0'), fresh = makeClient('2.0.0', models);
  const clients = new Map<string, LiveCodexClient>([['openai-default', old]]);
  const state = { busy: false, now: 1000, version: '2.0.0', probes: 0, reviewerUpdate: true };
  const profiles = [{ id: 'openai-default', bin: '/test/codex', clients, create: () => fresh }];
  const health = new WeixinServiceHealth(dir, 'test', profiles, () => state.busy,
    async () => state.version, () => state.now, async () => {
      state.probes++;
      return { approvalsReviewer: true, reviewerUpdate: state.reviewerUpdate, goals: false };
    });
  return { dir, old, fresh, clients, state, profiles, health };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test('reports backend version from the running process initialize handshake', async () => {
  const client = new CodexAppClient({ codexCliBin: '/unused' });
  client.request = async () => ({ userAgent: 'codexbridge/0.177.4 (macOS 26; arm64) terminal (codexbridge; 0.1.0)' });
  client.send = () => {};
  await client.initialize();
  assert.equal(client.runningVersion, '0.177.4');
  client.request = async () => ({});
  await client.initialize();
  assert.equal(client.runningVersion, null);
});

test('validates a new backend and swaps it only at an idle poll boundary', async t => {
  const { health, old, fresh, clients, state } = fixture(t);
  health.beforePoll();
  await tick();
  assert.equal(fresh.checks, 1);
  assert.equal(clients.get('openai-default'), old);
  state.busy = true;
  health.beforePoll();
  assert.equal(health.snapshot.reload, 'waiting_for_idle');
  assert.equal(old.stopped, false);
  state.busy = false;
  health.beforePoll();
  assert.equal(clients.get('openai-default'), fresh);
  assert.equal(health.snapshot.codex[0].runningVersion, '2.0.0');
  assert.equal(old.stopped, true);
  await health.stop();
});

test('incompatible replacements keep the working CLI and skip probes until idle and changed', async t => {
  const { health, state, clients, old, fresh } = fixture(t);
  state.version = old.runningVersion;
  health.beforePoll();
  await tick();
  assert.equal(state.probes, 0);
  state.version = fresh.runningVersion;
  state.busy = true;
  state.now += 60_000;
  health.beforePoll();
  await tick();
  assert.equal(state.probes, 0);
  state.busy = false;
  state.reviewerUpdate = false;
  state.now += 5_000;
  health.beforePoll();
  await tick();
  health.beforePoll();
  assert.equal(health.snapshot.reload, 'validation_failed');
  assert.equal(state.probes, 1);
  assert.equal(fresh.starts, 0);
  assert.equal(clients.get('openai-default'), old);
  assert.equal(old.stopped, false);
  state.reviewerUpdate = true;
  state.now += 60_000;
  health.beforePoll();
  await tick();
  health.beforePoll();
  assert.equal(clients.get('openai-default'), fresh);
  assert.equal(state.probes, 2);
  await health.stop();
});

test('a failed candidate model list keeps the old backend available', async t => {
  const { health, old, fresh, clients } = fixture(t, []);
  health.beforePoll();
  await tick();
  health.beforePoll();
  assert.equal(health.snapshot.reload, 'validation_failed');
  assert.equal(clients.get('openai-default'), old);
  assert.equal(old.stopped, false);
  assert.equal(fresh.stopped, true);
  await health.stop();
});

test('keeps exact receipts and reauthorization state across service restarts for the same account', async t => {
  const { health, dir, profiles } = fixture(t);
  const messageId = '7537639062266672392';
  health.record({ kind: 'inbound', messageId });
  health.record({ kind: 'receipt', messageId });
  health.record({ kind: 'reauthorization_required' });
  health.record({ kind: 'poll_error' });
  await health.stop();
  const resumed = new WeixinServiceHealth(dir, 'test', profiles, () => false);
  assert.equal(resumed.snapshot.connection, 'reauthorization_required');
  assert.equal(readHealthSnapshot(dir)?.lastReceipt?.messageId, messageId);
  resumed.record({ kind: 'poll_ok' });
  assert.equal(resumed.snapshot.connection, 'connected');
  await resumed.stop();
  const switched = new WeixinServiceHealth(dir, 'different-account', profiles, () => false);
  assert.equal(switched.snapshot.lastInbound, null);
  await switched.stop();
});


test('embedded native API stays busy until model work ends after a caller disconnects', async t => {
  let signalEntered!: () => void;
  let unblock!: () => void;
  const entered = new Promise<void>(resolve => { signalEntered = resolve; });
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const server = new CodexNativeApiServer({
    resolveRuntimeContext: async () => {
      signalEntered();
      await blocked;
      throw new Error('finished test request');
    },
  });
  await server.start();
  t.after(() => server.stop());
  const controller = new AbortController();
  const call = fetch(server.baseUrl + '/v1/models', { signal: controller.signal }).catch(() => null);
  try {
    await entered;
    assert.equal(server.activeRequests, 1);
    controller.abort();
    await call;
    assert.equal(server.activeRequests, 1);
  } finally {
    unblock();
  }
  await tick();
  assert.equal(server.activeRequests, 0);
});
