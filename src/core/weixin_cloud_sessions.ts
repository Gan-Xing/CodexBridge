import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCloudTurn } from '../providers/codex/cloud_exec.js';
import type { InboundTextEvent } from '../types/platform.js';

interface Options {
  stateDir: string;
  weixinAccountId: string | null;
  allowedScopes: string[];
  getCodexAccountId: () => string | null;
  bin: string;
  cwd: string;
  environmentId?: string | null;
  locale?: string | null;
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

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function key(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function cloudCommand(text: string) {
  const match = /^\/cloud(?:\s+(\S+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return match && { action: (match[1] ?? 'help').toLowerCase(), arg: (match[2] ?? '').trim() };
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

  targets(event: InboundTextEvent): boolean {
    if (!this.weixin(event)) return false;
    if (cloudCommand(event.text)) return true;
    if (event.text.trimStart().startsWith('/')) return false;
    const scope = this.scope(event);
    return this.drainingRoutes ? this.drainingRoutes.has(scope) : Boolean(this.route(scope));
  }

  isTurn(event: InboundTextEvent): boolean {
    if (!this.targets(event)) return false;
    const command = cloudCommand(event.text);
    return !command || command.action === 'new' || command.action === 'reply';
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
    const english = (event.locale || this.options.locale || 'zh').toLowerCase().startsWith('en');
    const say = (zh: string, en: string) => english ? en : zh;
    if (this.drainingRoutes) {
      return say('服务正在关闭，这条消息未转发。请在服务恢复后重发。', 'The bridge is shutting down. This message was not forwarded. Please retry when the bridge is available.');
    }
    const wx = this.weixin(event)!;
    const scope = this.scope(event);
    const command = cloudCommand(event.text);
    const action = command?.action ?? 'reply';
    let arg = command?.arg ?? event.text.trim();
    let environmentId = this.options.environmentId || undefined;
    if (wx.chatType !== 'dm' || wx.senderId !== event.externalScopeId) {
      return say('云端会话仅支持已授权的微信私聊。', 'Cloud sessions require an authorized WeChat direct message.');
    }
    if ((action === 'local' || action === 'exit') && !arg) {
      // Clearing a route never reads or discloses another Codex account's threads.
      this.db.prepare('DELETE FROM routes WHERE scope=?').run(scope);
      return say('已切回本地会话。已提交的云端任务可能仍在运行。', 'Switched to local chat. Previously submitted Cloud work may still be running.');
    }
    if (!this.authorized.has(event.externalScopeId)) {
      return say('此微信私聊未获云端授权。使用 /cloud local 可回到本地。', 'This direct message has no Cloud access. Use /cloud local to return to local chat.');
    }
    const owner = this.owner(scope);
    if (!owner) return say('无法识别已登录的 Codex Cloud 账号。恢复登录后再试，或用 /cloud local 回到本地。', 'Cloud account identity is unavailable. Restore the login, or use /cloud local.');
    const route = this.route(scope);
    const selected = route?.owner === owner ? this.getChat(owner, route.n) : undefined;
    const number = arg ? positiveNumber(arg) : selected?.n;
    const noSession = say('没有找到这个云端会话。用 /cloud list 查看编号，或用 /cloud new <任务> 新建。', 'Cloud session not found. Use /cloud list or /cloud new <prompt>.');
    const label = (s: Chat['state']) => ({ running: say('等待云端回复', 'awaiting Cloud reply'), done: say('已完成', 'completed'), failed: say('失败', 'failed'), interrupted: say('结果待核对', 'outcome unknown') })[s];
    switch (action) {
      case '-h':
      case '--help':
      case 'help':
        return say('官方 Codex Cloud 会话', 'Official Codex Cloud sessions') + '\n' + [
          say('/cloud new [--env <环境ID>] <任务>  新建并选中云端会话；默认使用服务配置的环境或 GitHub 仓库', '/cloud new [--env <id>] <prompt>  Create a Cloud session using the configured environment or GitHub repository'),
          say('/cloud list  查看此私聊的云端会话', '/cloud list  List Cloud sessions for this chat'),
          say('/cloud open <编号>  选中之前的会话', '/cloud open <number>  Select an existing session'),
          say('/cloud status [编号]  查看桥接器记录的状态', '/cloud status [number]  Show the last status recorded by the bridge'),
          say('/cloud result [编号]  查看最近一次成功答复', '/cloud result [number]  Show the last successful reply'),
          say('/cloud reply <问题>  在选中会话追问，也可直接发送文字', '/cloud reply <prompt>  Continue the selected session, or just send text'),
          say('/cloud local  回到原本地会话', '/cloud local  Return to your local session'),
        ].join('\n');
      case 'list': {
        const rows = this.db.prepare('SELECT n FROM chats WHERE owner=? ORDER BY n DESC LIMIT 30').all(owner);
        return rows.length ? rows.map(row => {
          const chat = this.getChat(owner, Number(row.n))!;
          return `#${chat.n}${chat.n === selected?.n ? ' *' : ''}  ${label(chat.state)}  ${chat.title}`;
        }).join('\n') : say('此私聊暂无云端会话。用 /cloud new <任务> 开始。', 'No Cloud sessions in this chat. Use /cloud new <prompt>.');
      }
      case 'status':
      case 'result':
      case 'open': {
        if (action === 'status' && !arg && !selected) return say('当前未选中此账号的云端会话。用 /cloud list 查看。', 'No Cloud session selected for this account. Use /cloud list.');
        const chat = number && this.getChat(owner, number);
        if (!chat || (action === 'open' && !arg)) return noSession;
        if (action === 'status') {
          const detail = chat.error ? '\n' + describeError(chat.error, english) : '';
          return `#${chat.n}  ${label(chat.state)}  ${chat.title}` + (chat.thread ? `\nCodex Cloud UUID: ${chat.thread}` : '') + detail;
        }
        if (action === 'result') {
          const last = this.db.prepare("SELECT reply FROM runs WHERE owner=? AND n=? AND state='done' ORDER BY id DESC LIMIT 1").get(owner, chat.n);
          return last ? say(`云端会话 #${chat.n} 最近一次成功答复`, `Last successful reply from Cloud #${chat.n}`) + '\n' + last.reply
            : say(`云端会话 #${chat.n} 暂无成功答复。`, `No successful reply yet for Cloud #${chat.n}.`);
        }
        if (this.pending(scope)) return say('请等当前云端请求结束后再切换会话。', 'Wait for the current Cloud request before switching sessions.');
        if (!chat.thread) return say('没有取得该会话的云端 UUID，无法续聊。请在 Codex Cloud 核对后决定是否新建会话。', 'No Cloud UUID was received. Check Codex Cloud before starting another session.');
        this.db.prepare('UPDATE chats SET confirmed=? WHERE owner=? AND n=?').run(chat.run, owner, chat.n);
        this.select(scope, owner, chat.n);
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
    if (action === 'new' && /^--env(?:\s|$)/.test(arg)) {
      const match = /^--env[ \t]+([^\s]+)(?:\s+([\s\S]+))?$/.exec(arg);
      if (!match || !match[2]?.trim() || match[1].startsWith('-') || match[1].length > 256 || /[\u0000-\u001f\u007f]/u.test(match[1])) {
        return say('用 /cloud new --env <环境ID> <任务> 指定云端环境。', 'Use /cloud new --env <environment-id> <prompt>.');
      }
      environmentId = match[1];
      arg = match[2].trim();
    }
    if (!arg) return say(`用 /cloud ${action} <任务或问题> 提交文字。`, `Use /cloud ${action} <prompt>.`);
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
    const source = wx.messageId || event.metadata?.weixinDeliveryKey;
    if (typeof source !== 'string' || !source.trim()) return say('缺少微信消息标识，未提交任务。', 'Missing WeChat message identifier. No task was submitted.');
    const request = key(scope, source);
    if (this.db.prepare('SELECT 1 FROM runs WHERE request=?').get(request)) return say('这条微信消息已经处理。用 /cloud status 或 /cloud result 查看。', 'This WeChat message was already handled. Use /cloud status or /cloud result.');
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
      return say(`云端会话 #${n}`, `Cloud #${n}`) + '\n' + result.text;
    } catch (err) {
      const code = controller.signal.aborted ? 'interrupted' : typeof err === 'object' && err && 'code' in err ? String(err.code) : 'failed';
      if (!controller.signal.aborted) this.db.prepare("UPDATE runs SET state=?,error=? WHERE id=?").run(
        ['timeout', 'interrupted', 'protocol', 'output_limit'].includes(code) ? 'interrupted' : 'failed', safeCode(code), runId);
      return say(`云端会话 #${n}：`, `Cloud #${n}: `) + describeError(code, english);
    } finally { this.controllers.delete(controller); }
  }

  private select(scope: string, owner: string, n: number) {
    this.db.prepare('INSERT INTO routes VALUES(?,?,?) ON CONFLICT(scope) DO UPDATE SET owner=excluded.owner,n=excluded.n').run(scope, owner, n);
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
