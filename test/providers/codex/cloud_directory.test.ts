import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CloudDirectoryError, listCloudThreads, listCloudModels, readCloudThreadSettings } from '../../../src/providers/codex/cloud_directory.js';

const id = 'c4091211-025b-4e43-9b4e-39381ca4911e';
const account = 'account-for-tests';
const email = 'owner@example.invalid';
const expectedIdentity = JSON.stringify([account, email]);
const origin = 'https://codex-cloud-backend.chatgpt.com';

function length(n: number): number[] {
  return n >= 128 ? [(n & 127) | 128, ...length(Math.floor(n / 128))] : [n];
}
function bytes(tag: number, content: string | Buffer) {
  const value = Buffer.from(content);
  return Buffer.concat([Buffer.from([...length(tag * 8 + 2), ...length(value.length)]), value]);
}
function frame(content: Buffer) {
  const header = Buffer.alloc(5);
  header.writeUInt32BE(content.length, 1);
  return Buffer.concat([header, content]);
}
function page(records: Buffer[], cursor?: string) {
  return frame(Buffer.concat([bytes(1, Buffer.concat(records.map(record => bytes(1, record)))), ...(cursor ? [bytes(2, cursor)] : [])]));
}
function login(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), 'codex-directory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authPath = path.join(dir, 'auth.json');
  function save(access = 'fixture-access', currentAccount = account, addr = email) {
    writeFileSync(authPath, JSON.stringify({
      auth_mode: 'chatgpt', email: addr, tokens: { access_token: access, account_id: currentAccount },
    }));
  }
  save();
  return { authPath, expectedIdentity, limit: 3, save };
}

interface Exchange {
  stream: EventEmitter;
  headers: Record<string, string>;
  payload: Buffer;
}
function mockConnection(t: TestContext, respond: (exchange: Exchange, call: number) => void) {
  let calls = 0, closes = 0;
  t.mock.method(http2, 'connect', (destination: string, tls: object) => {
    assert.equal(destination, origin);
    assert.deepEqual(tls, { rejectUnauthorized: true, minVersion: 'TLSv1.2' });
    const session = Object.assign(new EventEmitter(), {
      destroy() { closes++; },
      request(headers: Record<string, string>) {
        const stream = Object.assign(new EventEmitter(), {
          end(payload: Buffer) { queueMicrotask(() => respond({ stream, headers, payload }, calls)); },
        });
        return stream;
      },
    });
    calls++;
    queueMicrotask(() => session.emit('connect'));
    return session;
  });
  return { calls: () => calls, closes: () => closes };
}
function finish(stream: EventEmitter, data: Buffer, status = '0') {
  stream.emit('response', { ':status': 200, 'content-type': 'application/grpc' });
  stream.emit('data', data.subarray(0, 3));
  stream.emit('data', data.subarray(3));
  stream.emit('trailers', { 'grpc-status': status });
  stream.emit('end');
}
const errorCode = (code: string) => (err: unknown) => err instanceof CloudDirectoryError && err.code === code
  && err.message === 'Cloud directory: ' + code;

test('sends only authenticated ListThreads to the fixed TLS origin, with all origins and an opaque page cursor', async t => {
  const opts = login(t);
  const record = Buffer.concat([
    bytes(14, id), bytes(17, 'Welcome\n back'), bytes(18, 'desktop-or-mobile'),
    bytes(12, Buffer.from([255])), bytes(22, Buffer.from([255])), bytes(99, 'unrelated snapshot data'),
    // 0.180.0 includes an optional section and its timestamp. Neither belongs in the directory.
    bytes(25, bytes(1, 'private section')), Buffer.from([...length(26 * 8), ...length(123456)]),
  ]);
  const conn = mockConnection(t, ({ stream, headers, payload }, call) => {
    assert.equal(headers.authorization, 'Bearer fixture-access');
    assert.equal(headers['chatgpt-account-id'], account);
    assert.equal(headers[':path'], '/oaiproto.codex_app_server_backend.ThreadService/ListThreads');
    assert.equal(headers[':method'], 'POST');
    const fields = Buffer.from('10031802200228003200', 'hex');
    assert.deepEqual(payload, frame(call === 1 ? fields : Buffer.concat([bytes(1, 's+/='), fields])));
    finish(stream, call === 1 ? page([record], 's+/=') : page([]));
  });
  const first = await listCloudThreads(opts);
  assert.deepEqual(first, { items: [{ threadId: id, title: 'Welcome back' }], nextCursor: 's+/=' });
  assert.deepEqual(await listCloudThreads({ ...opts, cursor: first.nextCursor }), { items: [], nextCursor: null });
  assert.equal(conn.closes(), 2);
});

test('never falls back to private preview text when a thread has no title', async t => {
  const opts = login(t);
  mockConnection(t, ({ stream }) => finish(stream, page([Buffer.concat([bytes(14, id), bytes(22, 'private preview')])])));
  assert.equal((await listCloudThreads(opts)).items[0].title, '');
});

test('rejects account, expired login, protected workspace and invalid limits before opening a connection', async t => {
  const opts = login(t);
  const conn = mockConnection(t, () => assert.fail('network request was not expected'));
  await assert.rejects(listCloudThreads({ ...opts, expectedIdentity: 'different' }), errorCode('auth'));
  await assert.rejects(listCloudThreads({ ...opts, limit: 101 }), errorCode('input'));
  await assert.rejects(listCloudThreads({ ...opts, cursor: 'x'.repeat(4100) }), errorCode('input'));
  const jwt = (payload: object) => 'hdr.' + Buffer.from(JSON.stringify(payload)).toString('base64url') + '.sig';
  opts.save(jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'different' } }));
  await assert.rejects(listCloudThreads(opts), errorCode('auth'));
  opts.save(jwt({ exp: 1000 }));
  await assert.rejects(listCloudThreads(opts), errorCode('auth'));
  opts.save(jwt({ 'https://api.openai.com/auth': { chatgpt_account_is_fedramp: true } }));
  await assert.rejects(listCloudThreads(opts), errorCode('forbidden'));
  assert.equal(conn.calls(), 0);
});

test('discards the page when the login changes while listing', async t => {
  const opts = login(t);
  mockConnection(t, ({ stream }) => {
    opts.save('new-access', account, 'other@example.invalid');
    finish(stream, page([bytes(14, id)]));
  });
  await assert.rejects(listCloudThreads(opts), errorCode('auth'));
});

test('reuses a credential refreshed by the same host user once, without rotating refresh tokens', async t => {
  const opts = login(t);
  const conn = mockConnection(t, ({ headers, stream }, call) => {
    if (call === 1) {
      opts.save('renewed-access');
      finish(stream, Buffer.alloc(0), '16');
    } else {
      assert.equal(headers.authorization, 'Bearer renewed-access');
      finish(stream, page([]));
    }
  });
  assert.deepEqual(await listCloudThreads(opts), { items: [], nextCursor: null });
  assert.equal(conn.calls(), 2);
});

test('rejects redirects, forbidden replies, invalid frames, malformed lists and oversized responses without exposing their contents', async t => {
  const opts = login(t);
  const tests: Array<[string, (s: EventEmitter) => void]> = [
    ['network', s => s.emit('response', { ':status': 302, location: 'https://not-the-service.invalid/secret' })],
    ['forbidden', s => finish(s, Buffer.from('private error detail'), '7')],
    ['auth', s => finish(s, Buffer.alloc(0), '16')],
    ['protocol', s => finish(s, Buffer.from('invalid frame with private data'))],
    ['protocol', s => finish(s, page([bytes(14, 'bad-thread-id')]))],
    ['protocol', s => finish(s, frame(Buffer.from([0x0a, 0x80])))],
    ['protocol', s => finish(s, frame(Buffer.from([0x08, ...Array(12).fill(255)])))],
    ['protocol', s => finish(s, page(Array(4).fill(bytes(14, id))))],
    ['protocol', s => finish(s, Buffer.alloc(8 * 1024 * 1024 + 1))],
  ];
  const conn = mockConnection(t, ({ stream }, index) => tests[index - 1][1](stream));
  for (const [code] of tests) await assert.rejects(listCloudThreads(opts), errorCode(code));
  assert.equal(conn.closes(), tests.length);
});

test('an abort interrupts a pending request and releases its HTTP/2 session', async t => {
  const opts = login(t);
  const controller = new AbortController();
  const conn = mockConnection(t, () => controller.abort());
  await assert.rejects(listCloudThreads({ ...opts, signal: controller.signal }), errorCode('interrupted'));
  assert.equal(conn.closes(), 1);
});

test('reads only the exact stored UUID, model and effort without attaching or returning a transcript', async t => {
  const opts = login(t);
  const result = mockConnection(t, ({ stream, headers, payload }, call) => {
    assert.equal(headers[':method'], 'POST');
    assert.equal(headers[':path'], '/oaiproto.codex_app_server_backend.ThreadService/ReadThread');
    assert.equal(headers['chatgpt-account-id'], account);
    assert.deepEqual(payload, frame(bytes(1, id)));
    finish(stream, frame(bytes(1, Buffer.concat([
      bytes(14, call === 2 ? '00000000-0000-4000-8000-000000000001' : id),
      bytes(15, 'test-model'), bytes(17, 'private title'), bytes(21, 'private preview'),
      bytes(23, call === 3 ? 'high\n/unsafe' : 'high'),
    ]))));
  });
  const read = () => readCloudThreadSettings({ ...opts, threadId: id });
  assert.deepEqual(await read(), { model: 'test-model', effort: 'high' });
  await assert.rejects(read(), errorCode('protocol'));
  await assert.rejects(read(), errorCode('protocol'));
  await assert.rejects(readCloudThreadSettings({ ...opts, threadId: '../unknown' }), errorCode('input'));
  assert.equal(result.calls(), 3);
});

const model = {
  model: 'model-test', id: 'opaque', hidden: false, isDefault: true,
  defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
  inputModalities: ['text', 'image'], description: 'never display this',
};
function jsonPage(stream: EventEmitter, body: unknown) {
  stream.emit('response', { ':status': 200, 'content-type': 'application/json; charset=utf-8' });
  stream.emit('data', Buffer.from(JSON.stringify(body)));
  stream.emit('end');
}
test('Cloud model discovery follows bounded opaque cursors on the login origin and omits hidden models', async t => {
  const opts = login(t);
  const result = mockConnection(t, ({ stream, headers, payload }, call) => {
    assert.equal(headers[':method'], 'GET');
    assert.equal(headers['chatgpt-account-id'], account);
    assert.equal(headers.authorization, 'Bearer fixture-access');
    assert.equal(payload, undefined);
    const url = new URL(headers[':path'], origin);
    assert.equal(url.origin, origin);
    assert.equal(url.pathname, '/v2/models');
    assert.equal(url.searchParams.get('includeHidden'), 'false');
    assert.equal(url.searchParams.get('cursor'), call === 1 ? null : 'x&y?#');
    if (call === 1) jsonPage(stream, { data: [model, { ...model, model: 'private', hidden: true }], nextCursor: 'x&y?#' });
    else jsonPage(stream, { data: [{ ...model, model: 'text-only', isDefault: false, inputModalities: ['text'] }] });
  });
  assert.deepEqual(await listCloudModels(opts), [
    { model: 'model-test', isDefault: true, efforts: ['medium', 'high'], images: true },
    { model: 'text-only', isDefault: false, efforts: ['medium', 'high'], images: false },
  ]);
  assert.equal(result.calls(), 2);
  assert.equal(result.closes(), 2);
});

test('catalog refuses redirects, repeated cursors, malformed IDs, oversized data and changed identities', async t => {
  const opts = login(t);
  const result = mockConnection(t, ({ stream }, call) => {
    if (call === 1) stream.emit('response', { ':status': 302, location: 'https://invalid.example' });
    if (call === 2 || call === 3) jsonPage(stream, { data: [], nextCursor: 'duplicate' });
    if (call === 4) jsonPage(stream, { data: [{ ...model, model: 'wrong\n/cl -ok 12345678' }] });
    if (call === 5) jsonPage(stream, { data: [], private: 'x'.repeat(1024 * 1024) });
    if (call === 6) {
      opts.save('next-token', account, 'another@example.invalid');
      jsonPage(stream, { data: [model] });
    }
  });
  for (const code of ['network', 'protocol', 'protocol', 'protocol', 'auth']) {
    await assert.rejects(listCloudModels(opts), errorCode(code));
  }
  assert.equal(result.calls(), 6);
});
