import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CodexAppClient } from '../providers/codex/app_client.js';
import { cloudFileAuthArgs, cloudLoginEnv, readCloudIdentity } from '../providers/codex/cloud_identity.js';
import type { InboundTextEvent } from '../types/platform.js';
import { parseBridgeCommand } from './command_parser.js';
import type { WeixinCloudAccount } from './weixin_cloud_sessions.js';

interface LoginClient extends Pick<CodexAppClient, 'start' | 'stop' | 'request'> {
  on(event: 'notification', listener: (message: {method: string; params?: {loginId?: string; success?: boolean}}) => void): void;
}
interface Options {
  stateDir: string;
  botId: string | null;
  hostAuthPath: string;
  hostPeer: string | null;
  bin: string;
  getLocale?: (event: InboundTextEvent) => string | null;
  createClient?: (home: string) => LoginClient;
}
interface Login {
  client: LoginClient;
  home: string;
  id: string;
  url: string;
  code: string;
  timer: NodeJS.Timeout;
}
const generationPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
type Say = (zh: string, en: string) => string;

function deviceFlow(response: unknown) {
  const flow = response as {loginId?: string; verificationUrl?: string; userCode?: string} | null;
  if (!flow?.loginId || !flow.verificationUrl || !flow.userCode || !/^[A-Za-z0-9-]{4,32}$/.test(flow.userCode)) return null;
  const url = new URL(flow.verificationUrl);
  if (!['https://auth.openai.com', 'https://chatgpt.com'].includes(url.origin) || url.username || url.password) return null;
  return { id: flow.loginId, url: url.href, code: flow.userCode };
}

// A generation has its own CODEX_HOME. A late OAuth completion or refresh from a
// previous generation cannot reattach a credential after a logout or cancellation.
export class WeixinCloudAccounts {
  private pending = new Map<string, Login>();
  private queues = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(private options: Options) {}

  private scope(event: InboundTextEvent) {
    const wx = event.metadata?.weixin as {chatType?: unknown; senderId?: unknown; messageId?: unknown} | undefined;
    const messageId = wx?.messageId || event.metadata?.weixinDeliveryKey;
    if (event.platform !== 'weixin' || !this.options.botId || event.metadata?.codexbridge ||
      wx?.chatType !== 'dm' || !event.externalScopeId || wx.senderId !== event.externalScopeId ||
      typeof messageId !== 'string' || !messageId.trim()) return null;
    const id = createHash('sha256').update(JSON.stringify([this.options.botId, event.externalScopeId])).digest('hex');
    return path.join(this.options.stateDir, 'weixin', 'cloud', 'accounts', id);
  }

  private selectedHome(scope: string) {
    try {
      const generation = readFileSync(path.join(scope, 'current'), 'utf8');
      return generationPattern.test(generation) ? path.join(scope, generation) : null;
    } catch { return null; }
  }

  private select(scope: string, generation: string) {
    mkdirSync(scope, { recursive: true, mode: 0o700 });
    const temp = path.join(scope, randomUUID() + '.tmp');
    writeFileSync(temp, generation, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path.join(scope, 'current'));
  }

  private removeGenerations(scope: string) {
    for (const entry of readdirSync(scope, {withFileTypes: true})) {
      if (entry.isDirectory() && generationPattern.test(entry.name)) {
        rmSync(path.join(scope, entry.name), {recursive: true, force: true});
      }
    }
  }

  resolveAccount(event: InboundTextEvent): WeixinCloudAccount | null {
    const scope = this.scope(event);
    if (!scope || this.closed) return null;
    let authPath: string;
    if (existsSync(scope)) {
      const home = this.selectedHome(scope);
      if (!home) return null;
      authPath = path.join(home, 'auth.json');
    } else {
      if (event.externalScopeId !== this.options.hostPeer) return null;
      authPath = this.options.hostAuthPath;
    }
    const identity = readCloudIdentity(authPath);
    return identity ? { identity, authPath, codexHome: path.dirname(authPath) } : null;
  }

  // The caller additionally checks the explicit legacy shared-host allowlist.
  delegatedIdentity(event: InboundTextEvent) {
    const scope = this.scope(event);
    return scope && !this.closed && !existsSync(scope) ? readCloudIdentity(this.options.hostAuthPath) : null;
  }

  private enqueue<T>(scope: string, action: () => Promise<T>): Promise<T> {
    const next = (this.queues.get(scope) ?? Promise.resolve()).catch(() => {}).then(action);
    this.queues.set(scope, next);
    void next.finally(() => {
      if (this.queues.get(scope) === next) this.queues.delete(scope);
    }).catch(() => {});
    return next;
  }

  handle(event: InboundTextEvent): Promise<string> | null {
    if (!event.text.trimStart().startsWith('/')) return null;
    const cmd = parseBridgeCommand(event.text, {weixin: true});
    if (!cmd || cmd.helpRequested || !(cmd.name === 'login' || (cmd.name === 'cloud' && cmd.action === 'login'))) return null;
    const en = (this.options.getLocale?.(event) || event.locale || 'zh').toLowerCase().startsWith('en');
    const say: Say = (zh, english) => en ? english : zh;
    const scope = this.scope(event);
    if (!scope) return Promise.resolve(say('请在微信私聊中登录自己的账号。', 'Sign in to your account in a WeChat direct message.'));
    if (cmd.name === 'login' && event.externalScopeId === this.options.hostPeer) return null;
    const action = cmd.name === 'cloud' ? cmd.nestedAction : cmd.action;
    let verb = action ?? 'start';
    let extra = cmd.bodyText || cmd.tailText;
    if (cmd.name === 'login' && verb === 'list') verb = 'status';
    if (cmd.name === 'login' && extra === '1') { verb = 'status'; extra = ''; }
    if (cmd.literal || extra || !['start', 'status', 'cancel', 'logout'].includes(verb)) {
      return Promise.resolve(say('登录 /lg -c，状态 /lg -c -s，取消 /lg -c -x，退出 /lg -c -out。',
        'Sign in /lg -c, status /lg -c -s, cancel /lg -c -x, sign out /lg -c -out.'));
    }
    return this.enqueue(scope, () => this.command(scope, event, verb, say))
      .catch(() => say('云端登录暂时失败，请重试 /lg -c。', 'Cloud sign-in failed. Try /lg -c again.'));
  }

  private async command(scope: string, event: InboundTextEvent, verb: string, say: Say) {
    if (this.closed) return say('服务正在重启。', 'The service is restarting.');
    const pending = this.pending.get(scope);
    const account = this.resolveAccount(event);
    if (verb === 'logout' || (verb === 'cancel' && pending && !account)) {
      this.select(scope, '-');
      await this.finish(scope, true);
      this.removeGenerations(scope);
      return verb === 'logout' ? say('已退出本微信私聊的云端账号。可用 /lg -c 重新登录。', 'Signed out of Cloud in this DM. Use /lg -c to sign in.')
        : say('已取消此次云端登录。', 'Cloud sign-in cancelled.');
    }
    if (verb === 'cancel') return say('当前没有待确认的登录。', 'There is no pending sign-in.');
    if (account) {
      const [, label] = JSON.parse(account.identity);
      if (typeof label !== 'string') return say('已登录云端账号。发 /th -c 查看会话。', 'Signed in to Cloud. Send /th -c to list threads.');
      const email = label;
      return say('当前云端账号 ' + email + '。发 /th -c 查看会话。', 'Signed in as ' + email + '. Send /th -c to list threads.');
    }
    let flow = pending;
    if (!flow) {
      if (verb === 'status') return say('尚未登录云端，请发 /lg -c。', 'Send /lg -c to sign in to Cloud.');
      this.select(scope, '-');
      this.removeGenerations(scope);
      const home = path.join(scope, randomUUID());
      mkdirSync(home, {mode: 0o700});
      flow = await this.start(scope, home);
    }
    return say('打开 ' + flow.url + '，在官方页面输入 ' + flow.code + '。完成后发 /th -c 查看云端会话。',
      'Open ' + flow.url + ' and enter ' + flow.code + ' on the official page. Then send /th -c to list threads.');
  }

  private async start(scope: string, home: string): Promise<Login> {
    const client = this.options.createClient?.(home) ?? new CodexAppClient({
      codexCliBin: this.options.bin, codexCliArgs: [...cloudFileAuthArgs], appServerTransport: 'stdio',
      cwd: home, env: cloudLoginEnv(home),
    });
    try {
      await client.start();
      client.on('notification', message => {
        if (message?.method !== 'account/login/completed') return;
        void this.enqueue(scope, async () => {
          const pending = this.pending.get(scope);
          if (pending?.client !== client || pending.id !== message.params?.loginId) return;
          if (!this.closed && message.params?.success === true && readCloudIdentity(path.join(home, 'auth.json'))) {
            this.select(scope, path.basename(home));
          }
          await this.finish(scope, false);
        }).catch(() => {});
      });
      const data = deviceFlow(await client.request('account/login/start', {type: 'chatgptDeviceCode'}, {timeoutMs: 20_000}));
      if (!data || this.closed) throw new Error('Invalid or interrupted device login');
      const timer = setTimeout(() => {
        void this.enqueue(scope, async () => {
          if (this.pending.get(scope)?.client === client) await this.finish(scope, true);
        }).catch(() => {});
      }, 15 * 60_000);
      timer.unref();
      const flow = {client, home, timer, ...data};
      this.pending.set(scope, flow);
      return flow;
    } catch (error) {
      await client.stop().catch(() => {});
      rmSync(home, {recursive: true, force: true});
      throw error;
    }
  }

  private async finish(scope: string, cancel: boolean) {
    const pending = this.pending.get(scope);
    if (!pending) return;
    this.pending.delete(scope);
    clearTimeout(pending.timer);
    if (cancel) await pending.client.request('account/login/cancel', {loginId: pending.id}, {timeoutMs: 3_000}).catch(() => {});
    await pending.client.stop().catch(() => {});
    if (this.selectedHome(scope) !== pending.home) rmSync(pending.home, {recursive: true, force: true});
  }

  async close() {
    this.closed = true;
    await Promise.allSettled([...this.queues.values()]);
    await Promise.allSettled([...this.pending.keys()].map(scope => this.finish(scope, true)));
  }
}
