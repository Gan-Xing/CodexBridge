import { createHash } from 'node:crypto';
import path from 'node:path';
import { CodexAppClient } from './app_client.js';
import { CloudDirectoryError, listCloudThreads, listCloudModels, readCloudThreadSettings, type CloudMetadataOptions } from './cloud_directory.js';
import { cloudFileAuthArgs, cloudIdentityFromAuth, cloudLoginEnv, readCloudAuth } from './cloud_identity.js';

interface RefreshClient {
  start(): Promise<void>;
  request(method: string, params: object, options: { timeoutMs: number }): Promise<unknown>;
  stop(): Promise<void>;
}

interface Dependencies {
  list?: typeof listCloudThreads;
  models?: typeof listCloudModels;
  settings?: typeof readCloudThreadSettings;
  createClient?: (home: string) => RefreshClient;
  timeoutMs?: number;
  refreshTimeoutMs?: number;
}

interface Refresh {
  task: Promise<void>;
  controller: AbortController;
  waiters: number;
}

function checkSignal(signal: AbortSignal) {
  if (signal.aborted) throw new CloudDirectoryError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'interrupted');
}

function waitFor<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      try { checkSignal(signal); } catch (error) { reject(error); }
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function snapshot(query: CloudMetadataOptions) {
  const state = readCloudAuth(query.authPath);
  if (!query.expectedIdentity || cloudIdentityFromAuth(state) !== query.expectedIdentity) throw new CloudDirectoryError('auth');
  return {
    // Comparing digests avoids retaining access tokens while network calls are pending.
    fingerprint: createHash('sha256').update(state.tokens.accessToken).digest('hex'),
    canRefresh: Boolean(state.tokens.refreshToken),
  };
}

export function createCloudDirectoryList(bin: string, dependencies: Dependencies = {}): typeof listCloudThreads {
  return createCloudDirectory(bin, dependencies).list;
}

/** All read-only metadata requests for the same login share an official token refresh. */
export function createCloudDirectory(bin: string, dependencies: Dependencies = {}) {
  const timeoutMs = dependencies.timeoutMs ?? 50_000;
  const refreshTimeoutMs = dependencies.refreshTimeoutMs ?? 18_000;
  const createClient = dependencies.createClient ?? (home => new CodexAppClient({
    codexCliBin: bin, codexCliArgs: [...cloudFileAuthArgs], appServerTransport: 'stdio',
    cwd: home, env: cloudLoginEnv(home),
  }));
  const running = new Map<string, Refresh>();
  const cooldown = new Set<string>();

  async function refresh(query: CloudMetadataOptions, old: string, controller: AbortController) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(refreshTimeoutMs)]);
    checkSignal(signal);
    const current = snapshot(query);
    if (current.fingerprint !== old) return;
    if (!current.canRefresh) throw new CloudDirectoryError('auth');
    let client: RefreshClient;
    try {
      client = createClient(path.dirname(query.authPath));
      await waitFor(client.start(), signal);
      checkSignal(signal);
      if (snapshot(query).fingerprint !== old) return;
      // Official app-server RPC. It owns refresh-token rotation and persists the result in this CODEX_HOME.
      await waitFor(client.request('account/read', { refreshToken: true }, { timeoutMs: refreshTimeoutMs }), signal);
      checkSignal(signal);
      // The RPC can succeed with a cached account after an unsuccessful refresh.
      if (snapshot(query).fingerprint === old) throw new CloudDirectoryError('auth');
    } catch {
      checkSignal(signal);
      throw new CloudDirectoryError('auth');
    } finally {
      await client?.stop().catch(() => {});
    }
  }

  async function refreshOnce(query: CloudMetadataOptions, old: string, signal: AbortSignal) {
    checkSignal(signal);
    const key = JSON.stringify([query.authPath, query.expectedIdentity]);
    let pending = running.get(key);
    if (!pending) {
      if (cooldown.has(key)) throw new CloudDirectoryError('auth');
      cooldown.add(key);
      setTimeout(() => cooldown.delete(key), 60_000).unref();
      const controller = new AbortController();
      const task = refresh(query, old, controller).finally(() => running.delete(key));
      pending = { task, controller, waiters: 0 };
      running.set(key, pending);
    }
    pending.waiters++;
    try {
      await waitFor(pending.task, signal);
    } finally {
      if (--pending.waiters === 0 && running.get(key) === pending) pending.controller.abort();
    }
  }

  const reader = <T extends CloudMetadataOptions, R>(read: (query: T) => Promise<R>) => async (options: T) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    const query = { ...options, signal };
    checkSignal(signal);
    const before = snapshot(query);
    try {
      return await waitFor(read(query), signal);
    } catch (error) {
      checkSignal(signal);
      if (!(error instanceof CloudDirectoryError) || error.code !== 'auth') throw error;
    }
    const current = snapshot(query);
    if (current.fingerprint === before.fingerprint) await refreshOnce(query, before.fingerprint, signal);
    checkSignal(signal);
    snapshot(query);
    return waitFor(read(query), signal);
  };
  return {
    list: reader(dependencies.list ?? listCloudThreads),
    models: reader(dependencies.models ?? listCloudModels),
    settings: reader(dependencies.settings ?? readCloudThreadSettings),
  };
}
