import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { CloudDirectoryError, listCloudThreads } from '../../../src/providers/codex/cloud_directory.js';
import { createCloudDirectory, createCloudDirectoryList } from '../../../src/providers/codex/cloud_directory_refresh.js';

const page = { items: [], nextCursor: 'opaque-next' };
const auth = () => new CloudDirectoryError('auth');
const expired = 'eye.' + Buffer.from('{"exp":1000}').toString('base64url') + '.sig';

function deferred() {
  let resolve: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cloud-dir-refresh-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const authPath = path.join(home, 'auth.json');
  function save(token: string, member = 'one@example.invalid', refresh = 'fixture-refresh') {
    writeFileSync(authPath, JSON.stringify({ auth_mode: 'chatgpt', email: member, tokens: {
      account_id: 'workspace-test', access_token: token, refresh_token: refresh,
    }}));
  }
  save(expired);
  return { home, authPath, expectedIdentity: JSON.stringify(['workspace-test','one@example.invalid']), cursor: 'opaque-page', limit: 5, save };
}

test('an expired personal access token triggers the official refresh RPC and retries the requested page once', async t => {
  const f = fixture(t);
  let calls = 0, refreshes = 0, closes = 0;
  const read = createCloudDirectoryList('codex', {
    list: async q => {
      assert.equal(q.cursor, 'opaque-page');
      if (++calls === 1) return listCloudThreads(q); // Expires before any network connection.
      return page;
    },
    createClient: home => {
      assert.equal(home, f.home);
      return {
        start: async () => {},
        request: async (method, params) => {
          assert.equal(method, 'account/read');
          assert.deepEqual(params, { refreshToken: true });
          refreshes++;
          f.save('new-access');
          return {};
        },
        stop: async () => { closes++; },
      };
    },
  });
  assert.deepEqual(await read(f), page);
  assert.deepEqual([calls, refreshes, closes], [2, 1, 1]);
});

test('a same-user token renewed during the first list is retried without another rotation', async t => {
  const f = fixture(t);
  let calls = 0;
  const read = createCloudDirectoryList('codex', {
    list: async () => { if (++calls === 1) { f.save('renewed-elsewhere'); throw auth(); } return page; },
    createClient: () => assert.fail('already renewed'),
  });
  assert.deepEqual(await read(f), page);
  assert.equal(calls, 2);
});

test('revocation, no refreshed token and repeated 401 do not cause a refresh storm or expose RPC diagnostics', async t => {
  for (const rejected of [false, true]) {
    const f = fixture(t);
    let refreshes = 0, lists = 0, stopped = 0;
    const read = createCloudDirectoryList('codex', {
      list: async () => { lists++; throw auth(); },
      createClient: () => ({
        start: async () => {},
        request: async () => { refreshes++; if (rejected) throw new Error('private refresh token'); return { account: {} }; },
        stop: async () => { stopped++; },
      }),
    });
    for (let i = 0; i < 3; i++) await assert.rejects(read(f), { message: 'Cloud directory: auth' });
    assert.deepEqual([lists, refreshes, stopped], [3, 1, 1]);
  }
});

test('only authentication failure for an eligible current login can start refresh', async t => {
  const f = fixture(t);
  for (const code of ['forbidden', 'protocol', 'interrupted', 'timeout', 'network'] as const) {
    const read = createCloudDirectoryList('codex', {
      list: async () => { throw new CloudDirectoryError(code); },
      createClient: () => assert.fail('unrelated failure'),
    });
    await assert.rejects(read(f), { code });
  }
  f.save('access', 'one@example.invalid', '');
  const read = createCloudDirectoryList('codex', {
    list: async () => { throw auth(); },
    createClient: () => assert.fail('no personal refresh token'),
  });
  await assert.rejects(read(f), { code: 'auth' });
  await assert.rejects(read({ ...f, expectedIdentity: 'wrong-user' }), { code: 'auth' });
});

test('a shared refresh survives one cancelled waiter and returns no page to that caller', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  const started = deferred();
  const work = deferred();
  let renewed = false, refreshes = 0, closes = 0;
  const read = createCloudDirectoryList('codex', {
    list: async () => { if (!renewed) throw auth(); return page; },
    createClient: () => ({
      start: async () => {},
      request: async () => { refreshes++; started.resolve(); await work.promise; f.save('renewed'); renewed = true; },
      stop: async () => { closes++; },
    }),
  });
  const one = read({ ...f, signal: controller.signal });
  const two = read(f);
  await started.promise;
  controller.abort();
  await assert.rejects(one, { code: 'interrupted' });
  assert.equal(closes, 0);
  work.resolve();
  assert.deepEqual(await two, page);
  assert.deepEqual([refreshes, closes], [1, 1]);
});

test('shutdown cancels an abandoned refresh, timeout bounds the RPC, and account changes suppress retry', async t => {
  for (const mode of ['cancel', 'timeout', 'switch']) {
    const f = fixture(t);
    const entered = deferred();
    const closed = deferred();
    const controller = new AbortController();
    const hold = setTimeout(() => {}, 2000);
    t.after(() => clearTimeout(hold));
    let lists = 0;
    const read = createCloudDirectoryList('codex', {
      refreshTimeoutMs: mode === 'timeout' ? 50 : 1000,
      list: async () => { lists++; throw auth(); },
      createClient: () => ({
        start: async () => {},
        request: async () => {
          entered.resolve();
          if (mode === 'switch') { f.save('other-token', 'other@example.invalid'); return {}; }
          return new Promise(() => {});
        },
        stop: async () => { closed.resolve(); },
      }),
    });
    const result = read({ ...f, signal: controller.signal });
    await entered.promise;
    if (mode === 'cancel') controller.abort();
    await assert.rejects(result, { code: mode === 'cancel' ? 'interrupted' : mode === 'timeout' ? 'timeout' : 'auth' });
    await closed.promise;
    assert.equal(lists, 1);
  }
});

test('directory, model catalog and settings reads share one token refresh for a personal login', async t => {
  const f = fixture(t);
  const gate = deferred();
  let count = 0;
  let refreshed = false;
  const read = async <T>(data: T) => {
    if (!refreshed) throw auth();
    return data;
  };
  const settings = { model: 'model-1', effort: 'low' };
  const client = createCloudDirectory('codex', {
    list: () => read(page), models: () => read([]), settings: () => read(settings),
    createClient: () => ({
      async start() {}, async stop() {},
      async request(method) {
        assert.equal(method, 'account/read');
        count++;
        await gate.promise;
        f.save('refreshed');
        refreshed = true;
      },
    }),
  });
  const waiting = Promise.all([client.list(f), client.models(f), client.settings({ ...f, threadId: 'test-id' })]);
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  assert.deepEqual(await waiting, [page, [], settings]);
  assert.equal(count, 1);
});
