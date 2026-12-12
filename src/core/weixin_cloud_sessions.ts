import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCloudTurn } from '../providers/codex/cloud_exec.js';
import type { InboundTextEvent } from '../types/platform.js';
import { parseBridgeCommand } from './command_parser.js';

interface Options {
  stateDir: string;
  weixinAccountId: string | null;
  allowedScopes: string[];
  getCodexAccountId: () => string | null;
  bin: string;
  cwd: string;
  environmentId?: string | null;
  locale?: string | null;
  getLocale?: (event: InboundTextEvent) => string | null;
  run?: typeof runCloudTurn;
}

interface Chat {
  n: number;
  thread: string | null;
  title: string;
  confirmed: number | null;
  run: number;
  state: 'running' | 'done' | 'failed' | 'interrupted';
  error: string | null;
}

type WeixinEventInfo = { chatType?: string; senderId?: string; messageId?: string; attachmentCount?: number; attachmentErrors?: unknown[] };

// Session numbers start at 1. A zero route records a selection before any Cloud thread exists.
const waitingForTask = 0;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function key(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function positiveNumber(arg: string): number | null {
  const n = Number(arg);
  return /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(n) ? n : null;
}

// A single weixin serve process holds the state directory lock before constructing this service.
export class WeixinCloudSessions {
  private db: DatabaseSync;
  private readonly authorized: Set<string>;
  private readonly controllers = new Set<AbortController>();
  private readonly pendingLocalSwitches = new Map<string, symbol>();
  private drainingRoutes: Set<string> | null = null;
  private closed = false;

  constructor(private readonly options: Options) {
    const dir = path.join(options.stateDir, 'weixin', 'cloud');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.authorized = new Set(options.allowedScopes.map(s => s.trim()).filter(s => s && s !== '*'));
    this.db = new DatabaseSync(path.join(dir, 'sessions.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS chats (
        owner TEXT NOT NULL, n INTEGER NOT NULL, title TEXT NOT NULL, thread TEXT, confirmed INTEGER,
        PRIMARY KEY(owner,n)
      );
      CREATE TABLE IF NOT EXISTS routes (
        scope TEXT PRIMARY KEY, owner TEXT NOT NULL, n INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY, scope TEXT NOT NULL, owner TEXT NOT NULL, n INTEGER NOT NULL,
        request TEXT NOT NULL UNIQUE, state TEXT NOT NULL, reply TEXT, error TEXT
      );
      CREATE TABLE IF NOT EXISTS route_requests (request TEXT PRIMARY KEY);
      CREATE INDEX IF NOT EXISTS cloud_history ON runs(owner,n,id);
      CREATE UNIQUE INDEX IF NOT EXISTS cloud_inflight ON runs(scope) WHERE state='running';
      UPDATE runs SET state='interrupted' WHERE state='running';
    `);
  }

  private weixin(event: InboundTextEvent) {
    if (event.platform !== 'weixin' || event.metadata?.codexbridge) return null;
    const wx = event.metadata?.weixin as WeixinEventInfo | undefined;
    if (!wx?.senderId || !['dm', 'group'].includes(wx.chatType ?? '')) return null;
    return wx;
  }

  private scope(event: InboundTextEvent) {
    return key(this.options.weixinAccountId ?? '', event.externalScopeId);
  }

  private route(scope: string) {
    return this.db.prepare('SELECT owner,n FROM routes WHERE scope=?').get(scope) as {owner: string; n: number} | undefined;
  }

  private owner(scope: string) {
    try {
      const account = this.options.getCodexAccountId()?.trim();
      return account && this.options.weixinAccountId?.trim() ? key(scope, account) : null;
    } catch { return null; }
  }

  private isDirect(event: InboundTextEvent): boolean {
    const wx = this.weixin(event);
    return wx?.chatType === 'dm' && wx.senderId === event.externalScopeId;
  }

  private requestId(event: InboundTextEvent, scope: string) {
    const id = this.weixin(event)?.messageId || event.metadata?.weixinDeliveryKey;
    return typeof id === 'string' && id.trim() ? key(scope, id) : null;
  }

  private isEnglish(event: InboundTextEvent) {
    return (this.options.getLocale?.(event) || event.locale || this.options.locale || 'zh').toLowerCase().startsWith('en');
  }

  private say(event: InboundTextEvent) {
    const english = this.isEnglish(event);
    return (zh: string, en: string) => english ? en : zh;
  }

  localStatusHint(event: InboundTextEvent): string | null {
    const command = parseBridgeCommand(event.text, {weixin: true});
    if (command?.name !== 'status' || command.helpRequested || command.args.length > 1) return null;
    if (command.args.length && !['details', 'detail', 'full'].includes(command.args[0].toLowerCase())) return null;
    const destination = this.destinationHint(event);
    return destination && destination + this.say(event)('下方是本地会话状态。', ' Local session status follows.');
  }

  destinationHint(event: InboundTextEvent): string | null {
    if (this.drainingRoutes || !this.isDirect(event)) return null;
    const scope = this.scope(event);
    if (!this.requestId(event, scope)) return null;
    const route = this.route(scope);
    const say = this.say(event);
    if (!route) return say('当前文字发往本地会话。', 'Your next text goes to local chat.');
    if (!this.authorized.has(event.externalScopeId) || route.owner !== this.owner(scope)) {
      return say('云端文字提交已暂停，请核对登录和授权。', 'Cloud text submission is paused. Check the login and access.');
    }
    if (route.n === waitingForTask) {
      return say('当前等待第一条云端任务。', 'Waiting for the first Cloud task.');
    }
    return say('当前文字发往云端会话 #' + route.n + '。', 'Your next text goes to Cloud #' + route.n + '.');
  }

  // Complete a local selection only if the user has not chosen another route in the meantime.
  prepareLocalSwitch(event: InboundTextEvent): (() => boolean) | null {
    if (this.drainingRoutes || !this.isDirect(event)) return null;
    const scope = this.scope(event);
    const request = this.requestId(event, scope);
    if (!request || !this.route(scope) || this.handled(request)) return null;
    const token = this.pendingLocalSwitches.get(scope) ?? Symbol();
    this.pendingLocalSwitches.set(scope, token);
    return () => {
      if (this.drainingRoutes || this.pendingLocalSwitches.get(scope) !== token) return false;
      return this.changeRoute(scope, request, () => this.clearRoute(scope));
    };
  }

  targets(event: InboundTextEvent): boolean {
    if (!this.weixin(event)) return false;
    const command = parseBridgeCommand(event.text, {weixin: true});
    if (command?.helpRequested) return false;
    if (command?.name === 'cloud') return command.action !== 'help' && command.args.length > 0;
    if (event.text.trimStart().startsWith('/') && !(command && ['stop', 'retry'].includes(command.name) && !command.target)) return false;
    const scope = this.scope(event);
    return this.drainingRoutes ? this.drainingRoutes.has(scope) : Boolean(this.route(scope));
  }

  isTurn(event: InboundTextEvent): boolean {
    if (!this.targets(event)) return false;
    const command = parseBridgeCommand(event.text, {weixin: true});
    return !command || (['new', 'reply'].includes(command.action ?? '') && !!command.bodyText.trim() && !command.environmentError);
  }

  isBusy(): boolean { return this.controllers.size !== 0; }

  beginShutdown(): void {
    if (this.drainingRoutes) return;
    // Keep recognizing opted-in chats while the platform drains buffered inbound messages.
    this.drainingRoutes = new Set(this.db.prepare('SELECT scope FROM routes').all().map(row => String(row.scope)));
    for (const controller of this.controllers) controller.abort();
    this.db.exec("UPDATE runs SET state='interrupted' WHERE state='running'");
  }

  close(): void {
    if (this.closed) return;
    this.beginShutdown();
    this.closed = true;
    this.db.close();
  }

  private getChat(owner: string, n: number): Chat | undefined {
    return this.db.prepare(`SELECT c.n,c.thread,c.title,c.confirmed,r.id AS run,r.state,r.error
      FROM chats c JOIN runs r ON r.owner=c.owner AND r.n=c.n
      WHERE c.owner=? AND c.n=? ORDER BY r.id DESC LIMIT 1`).get(owner, n) as unknown as Chat | undefined;
  }

  async handle(event: InboundTextEvent): Promise<string | null> {
    if (!this.targets(event)) return null;
    const english = this.isEnglish(event);
    const say = (zh: string, en: string) => english ? en : zh;
    if (this.drainingRoutes) {
      return say('服务正在关闭，这条消息未转发。请在服务恢复后重发。', 'The bridge is shutting down. This message was not forwarded. Please retry when the bridge is available.');
    }
    const wx = this.weixin(event)!;
    const scope = this.scope(event);
    const request = this.requestId(event, scope);
    const duplicate = say('这条微信消息已经处理。用 /st 查看当前去向。', 'This WeChat message was already handled. Use /st for the current route.');
    const command = parseBridgeCommand(event.text, {weixin: true});
    let action = command ? command.action || command.name : 'reply';
    const arg = command ? command.bodyText : event.text;
    const environmentId = command?.environmentId ?? (this.options.environmentId || undefined);
    if (!this.isDirect(event)) {
      return say('云端会话仅支持已授权的微信私聊。', 'Cloud sessions require an authorized WeChat direct message.');
    }
    if (action === 'local' || action === 'exit') {
      if (arg.trim()) return say('请单独发送 /o -l 回到本地会话。', 'Send /o -l on its own to return to local chat.');
      // Clearing a route never reads or discloses another Codex account's threads.
      if (!this.changeRoute(scope, request, () => this.clearRoute(scope))) return duplicate;
      return say('已切回本地会话。已提交的云端任务可能仍在运行。', 'Switched to local chat. Previously submitted Cloud work may still be running.');
    }
    if (!this.authorized.has(event.externalScopeId)) {
      return say('此微信私聊未获云端授权。使用 /cloud local 可回到本地。', 'This direct message has no Cloud access. Use /cloud local to return to local chat.');
    }
    const owner = this.owner(scope);
    if (!owner) return say('无法识别已登录的 Codex Cloud 账号。恢复登录后再试，或用 /cloud local 回到本地。', 'Cloud account identity is unavailable. Restore the login, or use /cloud local.');
    const route = this.route(scope);
    const waiting = route?.owner === owner && route.n === waitingForTask;
    const selected = route?.owner === owner && !waiting ? this.getChat(owner, route.n) : undefined;
    const number = arg.trim() ? positiveNumber(arg.trim()) : selected?.n;
    const noSession = say('没有找到这个云端会话。用 /cloud list 查看编号，或用 /cloud new <任务> 新建。', 'Cloud session not found. Use /cloud list or /cloud new <prompt>.');
    const label = (s: Chat['state']) => ({ running: say('等待云端回复', 'awaiting Cloud reply'), done: say('已完成', 'completed'), failed: say('失败', 'failed'), interrupted: say('结果待核对', 'outcome unknown') })[s];
    const waitingStatus = say('已切到云端，请发送第一条文字任务。', 'Switched to Cloud. Send the first text task.');
    switch (action) {
      case 'stop':
      case 'retry': {
        let status = say('请核对当前 Codex 登录账号。', 'Check the current Codex login.');
        if (waiting) status = waitingStatus;
        if (selected) status = say('云端会话 #', 'Cloud #') + selected.n + '  ' + label(selected.state);
        const local = action === 'stop' ? '/sp -l' : '/rt -l';
        return status + '\n' + say('用 /st -c 查看状态，/cl -r 查看已有答复。如需操作本地请求，请用 ' + local + '。',
          'Use /st -c for status or /cl -r for a saved reply. To act on a local request, use ' + local + '.');
      }
      case 'list': {
        if (arg.trim()) return say('请单独发送 /th -c 查看云端会话。', 'Send /th -c on its own to list Cloud sessions.');
        const rows = this.db.prepare('SELECT n FROM chats WHERE owner=? ORDER BY n DESC LIMIT 30').all(owner);
        return rows.length ? rows.map(row => {
          const chat = this.getChat(owner, Number(row.n))!;
          return say('云端 #', 'Cloud #') + `${chat.n}${chat.n === selected?.n ? ' *' : ''}  ${label(chat.state)}  ${chat.title}`;
        }).join('\n') : say('此私聊暂无云端会话。用 /cloud new <任务> 开始。', 'No Cloud sessions in this chat. Use /cloud new <prompt>.');
      }
      case 'status':
      case 'result':
      case 'open': {
        if (waiting && !arg.trim() && (action === 'status' || action === 'result')) return waitingStatus;
        if (action === 'status' && !arg && !selected) return say('当前未选中此账号的云端会话。用 /cloud list 查看。', 'No Cloud session selected for this account. Use /cloud list.');
        const chat = number && this.getChat(owner, number);
        if (!chat || (action === 'open' && !arg)) return noSession;
        if (action === 'status') {
          const detail = chat.error ? '\n' + describeError(chat.error, english) : '';
          return say('桥接器最近记录：云端 #', 'Last recorded by the bridge: Cloud #') + `${chat.n}  ${label(chat.state)}  ${chat.title}` + (chat.thread ? `\nCodex Cloud UUID: ${chat.thread}` : '') + detail;
        }
        if (action === 'result') {
          const last = this.db.prepare("SELECT reply FROM runs WHERE owner=? AND n=? AND state='done' ORDER BY id DESC LIMIT 1").get(owner, chat.n);
          return last ? say(`云端会话 #${chat.n} 最近一次成功答复`, `Last successful reply from Cloud #${chat.n}`) + '\n' + last.reply
            : say(`云端会话 #${chat.n} 暂无成功答复。`, `No successful reply yet for Cloud #${chat.n}.`);
        }
        if (this.pending(scope)) return say('请等当前云端请求结束后再切换会话。', 'Wait for the current Cloud request before switching sessions.');
        if (!chat.thread) return say('没有取得该会话的云端 UUID，无法续聊。请在 Codex Cloud 核对后决定是否新建会话。', 'No Cloud UUID was received. Check Codex Cloud before starting another session.');
        if (!this.changeRoute(scope, request, () => {
          this.db.prepare('UPDATE chats SET confirmed=? WHERE owner=? AND n=?').run(chat.run, owner, chat.n);
          this.select(scope, owner, chat.n);
        })) return duplicate;
        return say(`已选中云端会话 #${chat.n}。下一条文字会发往 Codex Cloud。`, `Selected Cloud #${chat.n}. Your next text goes to Codex Cloud.`);
      }
      case 'new':
      case 'reply': break;
      default:
        return say('用 /cloud help 查看云端会话命令。', 'Use /cloud help for Cloud commands.');
    }
    if (event.attachments?.length || wx.attachmentCount || wx.attachmentErrors?.length) {
      return say('云端会话目前接收文字。附件未提交，请改发文字。', 'Cloud chat accepts text. Attachments were not submitted.');
    }
    if (command?.environmentError || (command?.environmentId && !arg.trim())) {
      return say('用 /nc -e <环境ID> <任务> 指定云端环境。', 'Use /nc -e <environment-id> <prompt>.');
    }
    if (waiting && action === 'reply' && arg.trim()) action = 'new';
    const arm = action === 'new' && !arg.trim() && command?.action === 'new' && !command.literal;
    if (!arm && !arg.trim()) return say('请发送文字任务。', 'Please send a text prompt.');
    if (!request) return say('缺少微信消息标识，未提交任务。', 'Missing WeChat message identifier. No task was submitted.');
    if (this.handled(request)) return duplicate;
    if (action === 'reply' && !selected) {
      return route && route.owner !== owner
        ? say('Codex 登录账号已改变。请用 /cloud list 选择当前账号的会话，或 /cloud local 返回。', 'The Codex account changed. Use /cloud list to select a session or /cloud local to return.')
        : noSession;
    }
    if (this.pending(scope)) return say('当前私聊有云端请求正在进行。用 /cloud status 查看。', 'A Cloud request is already in progress in this chat. Use /cloud status.');
    if (action === 'reply' && selected.state !== 'done' && (!selected.thread || selected.confirmed !== selected.run)) {
      return say(`上一次提交未确认成功。请先在 Codex Cloud 核对；已有 UUID 时，输入 /cloud open ${selected.n} 后可继续。否则请显式新建会话。`,
        `The last submission did not complete successfully. Check Codex Cloud first. If a UUID was received, use /cloud open ${selected.n} to continue; otherwise start a new session explicitly.`);
    }
    if (arm) {
      return this.changeRoute(scope, request, () => this.select(scope, owner, waitingForTask)) ? waitingStatus : duplicate;
    }
    let n: number, runId: number;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (action === 'new') {
        n = Number(this.db.prepare('SELECT COALESCE(MAX(n),0)+1 AS n FROM chats WHERE owner=?').get(owner).n);
        this.db.prepare('INSERT INTO chats(owner,n,title) VALUES(?,?,?)').run(owner, n, [...arg.replace(/\s+/g, ' ')].slice(0, 48).join(''));
        this.select(scope, owner, n);
      } else { n = selected.n; }
      runId = Number(this.db.prepare("INSERT INTO runs(scope,owner,n,request,state) VALUES(?,?,?,?,'running')").run(scope, owner, n, request).lastInsertRowid);
      this.db.exec('COMMIT');
      if (action === 'new') this.pendingLocalSwitches.delete(scope);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }

    const controller = new AbortController();
    this.controllers.add(controller);
    const expectedThread = action === 'reply' ? selected.thread : null;
    let observed = expectedThread;
    let identityVerified = false;
    const recordThread = (id: string) => {
      if (controller.signal.aborted) throw Object.assign(new Error('Bridge shutting down'), { code: 'interrupted' });
      if (!uuidPattern.test(id) || (observed && id !== observed)) throw new Error('Invalid Cloud thread identity');
      if (!identityVerified && this.owner(scope) !== owner) {
        throw Object.assign(new Error('Cloud account changed during submission'), { code: 'auth' });
      }
      identityVerified = true;
      observed = id;
      this.db.prepare('UPDATE chats SET thread=? WHERE owner=? AND n=?').run(id, owner, n);
    };
    try {
      const result = await (this.options.run ?? runCloudTurn)({
        bin: this.options.bin, cwd: this.options.cwd, prompt: arg, signal: controller.signal, onThreadStarted: recordThread,
        ...(expectedThread ? {threadId: expectedThread} : {environmentId}),
      });
      recordThread(result.threadId);
      if (!result.text?.trim()) throw new Error('No Cloud reply');
      this.db.prepare("UPDATE runs SET state='done', reply=? WHERE id=?").run(result.text, runId);
      if (this.owner(scope) !== owner) return say('云端请求已结束。切回提交时的账号后用 /cloud result 查看。', 'The Cloud request finished. Switch back to its account and use /cloud result.');
      const current = action === 'new' ? this.route(scope) : null;
      const followup = current?.owner === owner && current.n === n
        ? say('。直接发文字可继续此云端会话。', '. Send plain text to continue this Cloud session.') : '';
      return say(`云端会话 #${n}`, `Cloud #${n}`) + followup + '\n' + result.text;
    } catch (err) {
      const code = controller.signal.aborted ? 'interrupted' : typeof err === 'object' && err && 'code' in err ? String(err.code) : 'failed';
      if (!controller.signal.aborted) this.db.prepare("UPDATE runs SET state=?,error=? WHERE id=?").run(
        ['timeout', 'interrupted', 'protocol', 'output_limit'].includes(code) ? 'interrupted' : 'failed', safeCode(code), runId);
      return say(`云端会话 #${n}：`, `Cloud #${n}: `) + describeError(code, english) + '\n/st -c ' + n;
    } finally { this.controllers.delete(controller); }
  }

  private select(scope: string, owner: string, n: number) {
    this.db.prepare('INSERT INTO routes VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET owner=excluded.owner,n=excluded.n').run(scope, owner, n);
  }

  private clearRoute(scope: string) {
    this.db.prepare('DELETE FROM routes WHERE scope=?').run(scope);
  }

  private handled(request: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM runs WHERE request=? UNION ALL SELECT 1 FROM route_requests WHERE request=? LIMIT 1').get(request, request);
  }

  private changeRoute(scope: string, request: string | null, change: () => void): boolean {
    if (request && this.handled(request)) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      change();
      if (request) this.db.prepare('INSERT INTO route_requests(request) VALUES(?)').run(request);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.pendingLocalSwitches.delete(scope);
    return true;
  }

  private pending(scope: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE scope=? AND state='running'").get(scope));
  }
}

function safeCode(code: string) {
  return ['timeout','interrupted','needs_input','auth','environment','failed','protocol','output_limit','launch'].includes(code) ? code : 'failed';
}

function describeError(code: string, english: boolean): string {
  const descriptions: Record<string, [string,string]> = {
    timeout: ['等待云端回复超时，请先在 Codex Cloud 核对进度。', 'Timed out waiting for Cloud. Check Codex Cloud before resubmitting.'],
    interrupted: ['本机已停止等待，云端任务可能仍在运行。', 'Local waiting stopped. The Cloud task may still be running.'],
    needs_input: ['云端需要批准或补充输入。请先到 Codex Cloud 处理。', 'Cloud needs approval or input. Open Codex Cloud to continue.'],
    auth: ['请检查当前 ChatGPT 登录是否有 Codex Cloud 权限。', 'Check that the current ChatGPT login can access Codex Cloud.'],
    environment: ['请检查云端环境标识、GitHub 仓库连接和当前账号的环境权限。', 'Check the saved Cloud environment, GitHub repository connection, and account permissions.'],
    launch: ['无法启动 Codex CLI，请检查版本和路径。', 'Unable to launch the Codex CLI. Check its version and path.'],
    failed: ['未取得成功答复。请用 /cloud status 并在 Codex Cloud 核对任务。', 'No successful reply received. Use /cloud status and check Codex Cloud.'],
    protocol: ['无法确认云端会话或回复。请先到 Codex Cloud 核对。', 'Could not confirm the Cloud session or reply. Check Codex Cloud.'],
    output_limit: ['云端输出超过接收上限。请到 Codex Cloud 查看。', 'Cloud output exceeded the receiving limit. Check Codex Cloud.'],
  };
  return descriptions[safeCode(code)][english ? 1 : 0];
}
