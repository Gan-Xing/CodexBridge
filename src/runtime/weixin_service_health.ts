import { exec, execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { WeixinServiceActivity } from '../platforms/weixin/plugin.js';
import { createCodexCliLaunchSpec } from '../providers/codex/cli_command.js';
import { readCodexProtocol, supportsReviewerSwitching } from '../providers/codex/cli_capabilities.js';

export async function readCodexDiskVersion(bin: string): Promise<string> {
  const spec = createCodexCliLaunchSpec({ command: bin, args: ['--version'] });
  const options = { timeout: 6000, windowsHide: true, maxBuffer: 32_768 };
  const { stdout } = spec.args === null
    ? await promisify(exec)(spec.command, options)
    : await promisify(execFile)(spec.command, spec.args, options);
  const version = stdout.trim().match(/^codex(?:-cli)?\s+(\d+\.\d+\.\d+[\w.+-]*)$/mu)?.[1];
  if (!version) throw new Error('Unexpected Codex version output');
  return version;
}

export interface LiveCodexClient {
  runningVersion?: string | null;
  isConnected(): boolean;
  start(): Promise<void>;
  listModels(): Promise<unknown[]>;
  stop(): Promise<void>;
}

export interface MonitoredProfile {
  id: string;
  bin: string;
  clients: Map<string, LiveCodexClient>;
  create(): LiveCodexClient;
}

export function healthFile(stateDir: string) {
  return path.join(stateDir, 'runtime', 'weixin-health.json');
}

export function readHealthSnapshot(stateDir: string) {
  try {
    return JSON.parse(fs.readFileSync(healthFile(stateDir), 'utf8')) as WeixinHealthSnapshot;
  } catch { return null; }
}

interface WeixinHealthSnapshot {
  pid: number;
  account: string;
  updatedAt: string;
  connection: 'starting' | 'connected' | 'poll_error' | 'reauthorization_required' | 'stopped';
  lastPollAt: string | null;
  lastInbound: { at: string; messageId: string | null } | null;
  lastReceipt: { at: string; messageId: string | null } | null;
  busy: boolean;
  reload: 'idle' | 'waiting_for_idle' | 'validating' | 'validation_failed' | 'version_unavailable';
  lastReloadAt: string | null;
  codex: { profile: string; diskVersion: string | null; runningVersion: string | null }[];
}

interface Replacement {
  profile: MonitoredProfile;
  previous: LiveCodexClient;
  candidate: LiveCodexClient;
}

export class WeixinServiceHealth {
  readonly snapshot: WeixinHealthSnapshot;
  private diskVersions = new Map<string, string>();
  private ready: Replacement[] = [];
  private checking: Promise<void> | null = null;
  private nextCheck = 0;
  private closed = false;
  private writeErrorReported = false;

  constructor(
    private readonly stateDir: string,
    accountId: string | null,
    private readonly profiles: MonitoredProfile[],
    private readonly isBusy: () => boolean,
    private readonly readVersion = readCodexDiskVersion,
    private readonly now = Date.now,
    private readonly readProtocol = readCodexProtocol,
  ) {
    const account = createHash('sha256').update(accountId ?? '').digest('hex').slice(0, 16);
    const previous = readHealthSnapshot(stateDir);
    const same = previous?.account === account ? previous : null;
    this.snapshot = {
      pid: process.pid, account, updatedAt: '', connection: same?.connection === 'reauthorization_required' ? same.connection : 'starting',
      lastPollAt: same?.lastPollAt ?? null, lastInbound: same?.lastInbound ?? null, lastReceipt: same?.lastReceipt ?? null,
      busy: false, reload: 'idle', lastReloadAt: previous?.lastReloadAt ?? null, codex: [],
    };
    this.save();
  }

  record(activity: WeixinServiceActivity) {
    if (this.closed) return;
    const at = new Date(this.now()).toISOString();
    switch (activity.kind) {
      case 'poll_ok': this.snapshot.connection = 'connected'; this.snapshot.lastPollAt = at; break;
      case 'poll_error':
        if (this.snapshot.connection !== 'reauthorization_required') this.snapshot.connection = 'poll_error';
        break;
      case 'reauthorization_required': this.snapshot.connection = activity.kind; break;
      case 'inbound': this.snapshot.lastInbound = { at, messageId: activity.messageId }; break;
      case 'receipt': this.snapshot.lastReceipt = { at, messageId: activity.messageId }; break;
    }
    this.save();
  }

  // Called between poll batches, when no synchronous slash command is being dispatched.
  beforePoll() {
    if (this.closed) return;
    if (this.ready.length) {
      if (this.isBusy()) {
        this.snapshot.reload = 'waiting_for_idle';
      } else {
        const retiring: LiveCodexClient[] = [];
        for (const { profile, previous, candidate } of this.ready) {
          if (profile.clients.get(profile.id) === previous && candidate.isConnected()) {
            // Swap synchronously. New HTTP requests use the replacement even while the old process exits.
            profile.clients.set(profile.id, candidate);
            retiring.push(previous);
            this.snapshot.lastReloadAt = new Date(this.now()).toISOString();
          } else {
            retiring.push(candidate);
          }
        }
        this.ready = [];
        this.snapshot.reload = 'idle';
        void Promise.allSettled(retiring.map(client => client.stop()));
      }
    }
    if (!this.checking && !this.ready.length && this.now() >= this.nextCheck) {
      this.nextCheck = this.now() + 60_000;
      this.checking = this.prepare().finally(() => { this.checking = null; });
    }
    this.save();
  }

  private async prepare() {
    const replacements: Replacement[] = [];
    const bins = new Set(this.profiles.map(profile => profile.bin));
    const checked = new Set<string>();
    try {
      for (const bin of bins) {
        try { this.diskVersions.set(bin, await this.readVersion(bin)); }
        catch { this.diskVersions.delete(bin); }
      }
      if (this.closed) return;
      this.snapshot.reload = this.diskVersions.size < bins.size ? 'version_unavailable' : 'idle';
      for (const profile of this.profiles) {
        const previous = profile.clients.get(profile.id);
        const disk = this.diskVersions.get(profile.bin);
        if (!disk || !previous?.isConnected() || !previous.runningVersion || previous.runningVersion === disk) continue;
        if (this.isBusy()) {
          this.snapshot.reload = 'waiting_for_idle';
          this.nextCheck = Math.min(this.nextCheck, this.now() + 5000);
          continue;
        }
        this.snapshot.reload = 'validating';
        // Check each changed executable once, never during normal polling or on an active turn.
        if (!checked.has(profile.bin)) {
          if (!supportsReviewerSwitching(await this.readProtocol(profile.bin))) {
            throw new Error('New backend cannot confirm approval reviewer changes');
          }
          checked.add(profile.bin);
        }
        if (this.closed) return;
        const candidate = profile.create();
        replacements.push({ profile, previous, candidate });
        await candidate.start();
        if (candidate.runningVersion !== disk || !(await candidate.listModels()).length) {
          throw new Error('New backend failed version or model-catalog validation');
        }
      }
      if (!this.closed) this.ready = replacements.splice(0);
    } catch {
      this.snapshot.reload = 'validation_failed';
    } finally {
      await Promise.allSettled(replacements.map(({ candidate }) => candidate.stop()));
      if (!this.closed) this.save();
    }
  }

  async stop() {
    if (this.closed) return;
    this.closed = true;
    await this.checking;
    await Promise.allSettled(this.ready.map(({ candidate }) => candidate.stop()));
    this.ready = [];
    if (this.snapshot.connection !== 'reauthorization_required') this.snapshot.connection = 'stopped';
    this.save();
  }

  private save() {
    const file = healthFile(this.stateDir);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      this.snapshot.updatedAt = new Date(this.now()).toISOString();
      this.snapshot.busy = this.isBusy();
      this.snapshot.codex = this.profiles.map(profile => {
        const client = profile.clients.get(profile.id);
        return { profile: profile.id, diskVersion: this.diskVersions.get(profile.bin) ?? null,
          runningVersion: client?.isConnected() ? client.runningVersion ?? null : null };
      });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(this.snapshot) + '\n', { mode: 0o600, flag: 'wx' });
      fs.renameSync(temp, file);
      this.writeErrorReported = false;
    } catch {
      // A status-file error must not cause an acknowledged WeChat send to be retried.
      if (!this.writeErrorReported) process.stderr.write('[weixin] Could not write service health snapshot\n');
      this.writeErrorReported = true;
      try { fs.unlinkSync(temp); } catch { /* No partial snapshot. */ }
    }
  }
}
