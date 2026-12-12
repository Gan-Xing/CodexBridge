import http2, { type IncomingHttpHeaders } from 'node:http2';
import { decodeJwtPayload, extractCodexTokenIdentity, readCodexAuthState } from './auth_state.js';

// Only the unary ListThreads RPC. Protocol and field numbers from openai/codex
// rust-v0.177.4: cloud-client/src/{discovery,activation_wire}.rs.
const origin = 'https://codex-cloud-backend.chatgpt.com';
const rpc = '/oaiproto.codex_app_server_backend.ThreadService/ListThreads';
const maxBytes = 8 * 1024 * 1024;
const maxCursorBytes = 4096;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/iu;
const utf8 = new TextDecoder('utf-8', { fatal: true });

type DirectoryErrorCode = 'auth' | 'forbidden' | 'network' | 'protocol' | 'interrupted' | 'timeout' | 'input';
export class CloudDirectoryError extends Error {
  constructor(readonly code: DirectoryErrorCode) {
    super(`Cloud directory: ${code}`);
    this.name = 'CloudDirectoryError';
  }
}

export interface ListCloudThreadsOptions {
  authPath: string;
  expectedIdentity: string;
  cursor?: string | null;
  limit: number;
  signal?: AbortSignal;
}

export interface CloudDirectoryPage {
  items: Array<{ threadId: string; title: string }>;
  nextCursor: string | null;
}

function credentials({ authPath, expectedIdentity }: ListCloudThreadsOptions) {
  if (!authPath || !expectedIdentity) throw new CloudDirectoryError('auth');
  const state = readCodexAuthState(authPath);
  const identity = state?.identity;
  const accountId = identity?.accountId;
  const accessToken = state?.tokens.accessToken;
  if (identity?.authMode !== 'chatgpt' || !accountId || !accessToken
    || JSON.stringify([accountId, identity.email?.trim().toLowerCase() ?? null]) !== expectedIdentity
    || !/^[!-~]+$/u.test(accountId) || !/^[!-~]+$/u.test(accessToken)
    || (state.tokens.accountId && state.tokens.accountId !== accountId)) {
    throw new CloudDirectoryError('auth');
  }
  // The official Cloud preview borrows the host login. It does not rotate that login's refresh token.
  const tokenIdentity = extractCodexTokenIdentity({ accessToken });
  const expiry = tokenIdentity.accessTokenExpiresAt;
  if ((tokenIdentity.accountId && tokenIdentity.accountId !== accountId)
    || (identity.email && tokenIdentity.email && tokenIdentity.email.toLowerCase() !== identity.email.toLowerCase())) {
    throw new CloudDirectoryError('auth');
  }
  if (expiry != null && expiry <= Date.now()) throw new CloudDirectoryError('auth');
  for (const token of [state.tokens.idToken, accessToken]) {
    if (!token) continue;
    const claims = decodeJwtPayload(token);
    if (token.includes('.') && !claims) throw new CloudDirectoryError('auth');
    if (claims?.['https://api.openai.com/auth']?.chatgpt_account_is_fedramp) throw new CloudDirectoryError('forbidden');
  }
  return { accessToken, accountId };
}

function varint(value: number): number[] {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value & 127) | 128);
    value = Math.floor(value / 128);
  }
  return [...bytes, value];
}

function listRequest(limit: number, cursor?: string | null): Buffer {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (cursor != null && typeof cursor !== 'string')) {
    throw new CloudDirectoryError('input');
  }
  const cursorBytes = Buffer.from(cursor ?? '');
  if (cursorBytes.length > maxCursorBytes) throw new CloudDirectoryError('input');
  const fields = [
    // limit, updated_at descending, non-archived, all originators (including other clients).
    0x10, limit, 0x18, 2, 0x20, 2, 0x28, 0, 0x32, 0,
  ];
  const message = cursorBytes.length
    ? Buffer.concat([Buffer.from([0x0a, ...varint(cursorBytes.length)]), cursorBytes, Buffer.from(fields)])
    : Buffer.from(fields);
  const frame = Buffer.alloc(5);
  frame.writeUInt32BE(message.length, 1);
  return Buffer.concat([frame, message]);
}

// Yield length-delimited fields as views. Unknown fields are skipped in-place.
// In particular transcript, preview, paths, read receipts and other snapshot
// fields are never decoded into strings or returned to the caller.
function* byteFields(message: Buffer): Generator<[number, Buffer]> {
  let offset = 0;
  function readNumber(): number {
    let result = 0;
    for (let shift = 0; shift <= 28 && offset < message.length; shift += 7) {
      const byte = message[offset++];
      if (shift === 28 && byte > 15) break;
      result += (byte & 127) * (2 ** shift);
      if (byte < 128) return result;
    }
    throw new CloudDirectoryError('protocol');
  }
  while (offset < message.length) {
    const key = readNumber();
    const tag = key >>> 3;
    const wire = key & 7;
    if (!tag) throw new CloudDirectoryError('protocol');
    if (wire === 2) {
      const size = readNumber();
      const end = offset + size;
      if (end > message.length) throw new CloudDirectoryError('protocol');
      yield [tag, message.subarray(offset, end)];
      offset = end;
    } else if (wire === 0) {
      let length = 0;
      while (offset < message.length && message[offset] >= 128 && length < 9) { offset++; length++; }
      if (offset >= message.length || (length === 9 && message[offset] > 1)) throw new CloudDirectoryError('protocol');
      offset++;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > message.length) throw new CloudDirectoryError('protocol');
    } else throw new CloudDirectoryError('protocol');
  }
}

function textField(value: Buffer, max: number): string {
  if (value.length > max) throw new CloudDirectoryError('protocol');
  try { return utf8.decode(value); } catch { throw new CloudDirectoryError('protocol'); }
}

function decodeThread(record: Buffer) {
  let threadId: string | undefined;
  let title: string | undefined;
  for (const [tag, value] of byteFields(record)) {
    if (tag === 14) threadId = textField(value, 36);
    if (tag === 17) {
      const name = textField(value, 65536).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
      title = Array.from(name).slice(0, 250).join('');
    }
  }
  if (!threadId || !uuid.test(threadId)) throw new CloudDirectoryError('protocol');
  return { threadId: threadId.toLowerCase(), title: title ?? '' };
}

function decodePage(frame: Buffer, limit: number): CloudDirectoryPage {
  if (frame.length < 5 || frame[0] !== 0 || frame.readUInt32BE(1) !== frame.length - 5) throw new CloudDirectoryError('protocol');
  const items: CloudDirectoryPage['items'] = [];
  let hasList = false;
  let nextCursor: string | null = null;
  for (const [tag, value] of byteFields(frame.subarray(5))) {
    if (tag === 1) {
      if (hasList) throw new CloudDirectoryError('protocol');
      hasList = true;
      for (const [entry, record] of byteFields(value)) {
        if (entry !== 1) continue;
        if (items.length >= limit) throw new CloudDirectoryError('protocol');
        items.push(decodeThread(record));
      }
    } else if (tag === 2) nextCursor = textField(value, maxCursorBytes) || null;
  }
  if (!hasList) throw new CloudDirectoryError('protocol');
  return { items, nextCursor };
}

function grpcError(status: string): CloudDirectoryError {
  if (status === '16') return new CloudDirectoryError('auth');
  if (status === '7') return new CloudDirectoryError('forbidden');
  return new CloudDirectoryError('network');
}

function requestPage({ accessToken, accountId }: ReturnType<typeof credentials>, payload: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(new CloudDirectoryError('interrupted'));
  return new Promise<Buffer>((resolve, reject) => {
    // This connection never follows redirects or accepts a caller-provided host or TLS configuration.
    let session: http2.ClientHttp2Session;
    try { session = http2.connect(origin, { rejectUnauthorized: true, minVersion: 'TLSv1.2' }); }
    catch { return reject(new CloudDirectoryError('network')); }
    let finished = false;
    const timer = setTimeout(() => fail(new CloudDirectoryError('timeout')), 30_000);
    const aborted = () => fail(new CloudDirectoryError('interrupted'));
    function close() {
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
      session.destroy();
    }
    function fail(error: CloudDirectoryError) {
      if (finished) return;
      close();
      reject(error);
    }
    signal?.addEventListener('abort', aborted, { once: true });
    session.on('error', () => fail(new CloudDirectoryError('network')));
    session.on('close', () => fail(new CloudDirectoryError('network')));
    session.once('connect', () => {
      if (finished) return;
      try {
        const stream = session.request({
          ':method': 'POST', ':path': rpc,
          'content-type': 'application/grpc', 'te': 'trailers', 'grpc-accept-encoding': 'identity',
          authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': accountId,
          [http2.sensitiveHeaders]: ['authorization', 'chatgpt-account-id'],
        });
        let validResponse = false;
        let status: string | undefined;
        const chunks: Buffer[] = [];
        let bytes = 0;
        const readStatus = (headers: IncomingHttpHeaders) => {
          if (typeof headers['grpc-status'] === 'string') status = headers['grpc-status'];
        };
        stream.once('response', headers => {
          const httpStatus = headers[':status'];
          if (httpStatus === 401) return fail(new CloudDirectoryError('auth'));
          if (httpStatus === 403) return fail(new CloudDirectoryError('forbidden'));
          if (httpStatus !== 200 || !/^application\/grpc(?:\+\w+|;|$)/i.test(String(headers['content-type']))) {
            return fail(new CloudDirectoryError('network'));
          }
          validResponse = true;
          readStatus(headers);
        });
        stream.on('trailers', readStatus);
        stream.on('error', () => fail(new CloudDirectoryError('network')));
        stream.once('aborted', () => fail(new CloudDirectoryError('network')));
        stream.on('data', (chunk: Buffer) => {
          if (finished) return;
          bytes += chunk.length;
          if (bytes > maxBytes) return fail(new CloudDirectoryError('protocol'));
          chunks.push(chunk);
        });
        stream.once('end', () => {
          if (finished) return;
          if (!validResponse || status == null) return fail(new CloudDirectoryError('protocol'));
          if (status !== '0') return fail(grpcError(status));
          close();
          resolve(Buffer.concat(chunks, bytes));
        });
        stream.end(payload);
      } catch { fail(new CloudDirectoryError('network')); }
    });
  });
}

export async function listCloudThreads(options: ListCloudThreadsOptions): Promise<CloudDirectoryPage> {
  const payload = listRequest(options.limit, options.cursor);
  const initial = credentials(options);
  let response: Buffer;
  try { response = await requestPage(initial, payload, options.signal); }
  catch (error) {
    // A host login refresh can race a read. Retry once only if that exact user now has a newer credential.
    if (!(error instanceof CloudDirectoryError) || error.code !== 'auth') {
      throw error instanceof CloudDirectoryError ? error : new CloudDirectoryError('network');
    }
    const updated = credentials(options);
    if (updated.accessToken === initial.accessToken) throw error;
    response = await requestPage(updated, payload, options.signal);
  }
  credentials(options);
  return decodePage(response, options.limit);
}
