import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CloudTurnError, runCloudTurn } from '../providers/codex/cloud_exec.js';
import { inspectCloudExec } from '../providers/codex/cli_capabilities.js';
import { cleanCloudImageFiles, CloudImageError, prepareCloudImages, type CloudImage } from '../providers/codex/cloud_images.js';
import { validCloudModel, validCloudEffort, type CloudSelection } from '../providers/codex/cloud_models.js';
import { bindCloudModels, formatCatalog, formatSettings, modelLoginHint, modelReadError, modelUsage, selectionReceipt,
  validateCloudSelection, type CloudModelDirectory } from './weixin_cloud_models.js';
import { cloudAccountLabel, cloudProject, uploadPreview, WeixinCloudUploads } from './weixin_cloud_uploads.js';
import type { InboundTextEvent } from '../types/platform.js';
import { parseBridgeCommand } from './command_parser.js';
import { voiceKind } from './weixin_voice.js';

export interface WeixinCloudAccount { identity: string; authPath: string; codexHome: string }
interface Account { identity: string; personal?: WeixinCloudAccount }
interface DirectoryItem { threadId: string; title: string }
interface DirectoryQuery { expectedIdentity: string; authPath: string; cursor?: string | null; limit: number; signal?: AbortSignal }
interface DirectoryPage { items: readonly DirectoryItem[]; nextCursor: string | null }
interface DirectoryPosition { cursor: string | null; back: (string | null)[]; next: string | null }

interface Options {
  stateDir: string;
  weixinAccountId: string | null;
  allowedScopes: string[];
  delegatedAuthPath?: string;
  getCodexAccountId: (event: InboundTextEvent) => string | null;
  resolveAccount?: (event: InboundTextEvent) => WeixinCloudAccount | null;
  accountDirectory?: CloudModelDirectory & { list: (options: DirectoryQuery) => Promise<DirectoryPage> };
  bin: string;
  cwd: string;
  environmentId?: string | null;
  locale?: string | null;
  getLocale?: (event: InboundTextEvent) => string | null;
  run?: typeof runCloudTurn;
  inspectCli?: typeof inspectCloudExec;
}

interface Chat {
  n: number;
  thread: string | null;
  title: string;
  confirmed: number | null;
  run: number | null;
  state: 'imported' | 'running' | 'done' | 'failed' | 'interrupted';
  error: string | null;
}

type WeixinEventInfo = { accountId?: string; chatType?: string; senderId?: string; messageId?: string; attachmentCount?: number; attachmentErrors?: unknown[] };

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
  private readonly uploads: WeixinCloudUploads;
  private readonly imageRoot: string;
  private readonly preparing = new Map<string, AbortController>();
  private readonly controllers = new Set<AbortController>();
  private readonly directoryPages = new Map<string, DirectoryPosition>();
  private readonly listing = new Set<string>();
  private readonly pendingLocalSwitches = new Map<string, symbol>();
  private drainingRoutes: Set<string> | null = null;
  private closed = false;

  constructor(private readonly options: Options) {
    const dir = path.join(options.stateDir, 'weixin', 'cloud');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.uploads = new WeixinCloudUploads(options.stateDir, options.weixinAccountId);
    this.imageRoot = path.resolve(dir, 'uploads');
    cleanCloudImageFiles(this.imageRoot);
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
      CREATE TABLE IF NOT EXISTS directory_chats (
        owner TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(owner,n)
      );
      CREATE INDEX IF NOT EXISTS cloud_thread_lookup ON chats(owner, thread COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS upload_guards (scope TEXT PRIMARY KEY);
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

  private account(event: InboundTextEvent): Account | null {
    if (!this.isDirect(event) || !this.options.weixinAccountId?.trim()) return null;
    try {
      const personal = this.requestId(event, this.scope(event)) ? this.options.resolveAccount?.(event) : null;
      if (personal) {
        if (!personal.identity?.trim() || !personal.authPath?.trim() || !personal.codexHome?.trim()) return null;
        return { identity: personal.identity, personal: { ...personal } };
      }
      if (!this.authorized.has(event.externalScopeId)) return null;
      const identity = this.options.getCodexAccountId(event)?.trim();
      return identity ? { identity } : null;
    } catch { return null; }
  }

  private sameAccount(event: InboundTextEvent, expected: Account): boolean {
    const current = this.account(event);
    return !!current && current.identity === expected.identity && current.personal?.authPath === expected.personal?.authPath
      && current.personal?.codexHome === expected.personal?.codexHome;
  }

  private isDirect(event: InboundTextEvent): boolean {
    const wx = this.weixin(event);
    return wx?.chatType === 'dm' && wx.senderId === event.externalScopeId
      && (wx.accountId == null || wx.accountId === this.options.weixinAccountId);
  }

  private requestId(event: InboundTextEvent, scope: string) {
    const id = this.weixin(event)?.messageId || event.metadata?.weixinDeliveryKey;
    return typeof id === 'string' && id.trim() ? key(scope, id) : null;
  }

  private binding(owner: string, account: Account) {
    return key(owner, account.personal?.authPath ?? '', account.personal?.codexHome ?? '');
  }

  private guarded(scope: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM upload_guards WHERE scope=?').get(scope);
  }

  private cancelPreparation(scope: string) {
    this.uploads.clear(scope);
    this.preparing.get(scope)?.abort();
  }

  // Login commands are handled by a separate service, before Cloud routing.
  beforeLogin(event: InboundTextEvent) {
    if (!this.drainingRoutes && this.isDirect(event)) this.cancelPreparation(this.scope(event));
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
    const account = this.account(event);
    if (this.guarded(scope)) this.uploads.get(scope, account ? this.binding(key(scope, account.identity), account) : null);
    if (!account || route.owner !== key(scope, account.identity) ||
      (!account.personal && this.db.prepare('SELECT 1 FROM directory_chats WHERE owner=? AND n=?').get(route.owner, route.n))) {
      return say('云端文字提交已暂停，请核对登录和授权。', 'Cloud text submission is paused. Check the login and access.');
    }
    if (this.guarded(scope)) return say('云端截图待处理。用 /st -c 核对，或 /cl -x 取消。',
      'Cloud screenshots need attention. Check /st -c or cancel with /cl -x.');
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
    // A first /nc -m can still be checking the account before a route exists.
    if (!request || (!this.route(scope) && !this.preparing.has(scope)) || this.handled(request)) return null;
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
    if (command?.name === 'cloud') return !['help', 'login'].includes(command.action ?? '') && command.args.length > 0;
    if (event.text.trimStart().startsWith('/') && !(command && ['stop', 'retry', 'steer', 'answer', 'goal', 'usage'].includes(command.name) && !command.target)) return false;
    const scope = this.scope(event);
    return this.drainingRoutes ? this.drainingRoutes.has(scope) : Boolean(this.route(scope));
  }

  isTurn(event: InboundTextEvent): boolean {
    if (!this.targets(event)) return false;
    const command = parseBridgeCommand(event.text, {weixin: true});
    return !command || ['confirm', 'model', 'models'].includes(command.action ?? '')
      || (['new', 'reply'].includes(command.action ?? '') && !!command.bodyText.trim() && !command.environmentError);
  }

  isBusy(): boolean { return this.controllers.size !== 0; }

  beginShutdown(): void {
    if (this.drainingRoutes) return;
    // Keep recognizing opted-in chats while the platform drains buffered inbound messages.
    this.drainingRoutes = new Set(this.db.prepare('SELECT scope FROM routes').all().map(row => String(row.scope)));
    this.uploads.close();
    for (const controller of this.controllers) controller.abort();
    this.db.exec("UPDATE runs SET state='interrupted' WHERE state='running'");
  }

  close(): void {
    if (this.closed) return;
    this.beginShutdown();
    this.closed = true;
    this.db.close();
  }

  private getChat(owner: string, n: number, personal: boolean): Chat | undefined {
    return this.db.prepare(`SELECT c.n,c.thread,c.title,c.confirmed,r.id AS run,COALESCE(r.state,'imported') AS state,r.error
      FROM chats c LEFT JOIN runs r ON r.owner=c.owner AND r.n=c.n
      LEFT JOIN directory_chats d ON d.owner=c.owner AND d.n=c.n
      WHERE c.owner=? AND c.n=? AND (? OR d.n IS NULL)
      ORDER BY r.id DESC LIMIT 1`).get(owner, n, Number(personal)) as unknown as Chat | undefined;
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
    let arg = command ? command.bodyText : event.text;
    let environmentId = command?.environmentId ?? (this.options.environmentId || undefined);
    const hasMedia = !!(event.attachments?.length || wx.attachmentCount || wx.attachmentErrors?.length);
    if (!this.isDirect(event)) {
      return say('云端会话仅支持已授权的微信私聊。', 'Cloud sessions require an authorized WeChat direct message.');
    }
    if (voiceKind(event) && voiceKind(event) !== 'transcript') {
      return say('云端仅接收微信转写文字。原音未发送，请补发文字，或用 /o -l 回本地再发语音。',
        'Cloud accepts WeChat transcripts only. No recording sent. Type the message or use /o -l and resend the voice note locally.');
    }
    if (command?.name === 'goal' || command?.name === 'usage') {
      return say('当前在云端。/goal 和 /usage 只操作本地线程，请先用 /o -l 回本地。',
        'This chat is routed to Cloud. Use /o -l to return to a local thread before /goal or /usage.');
    }
    if (command?.name === 'steer' || command?.name === 'answer') {
      return say('云端任务暂不支持中途补充或回答。请在 Codex 客户端处理，或用 /o -l 切回本地。',
        'Cloud turns do not support live updates or answers here. Use the Codex client or /o -l to return to local chat.');
    }
    if (action === 'local' || action === 'exit') {
      if (arg.trim()) return say('请单独发送 /o -l 回到本地会话。', 'Send /o -l on its own to return to local chat.');
      // Clearing a route never reads or discloses another Codex account's threads.
      if (!this.changeRoute(scope, request, () => this.clearRoute(scope))) return duplicate;
      return say('已切回本地会话。已提交的云端任务可能仍在运行。', 'Switched to local chat. Previously submitted Cloud work may still be running.');
    }
    if (action === 'cancel') {
      if (hasMedia || arg.trim() || !request) return say('请单独发送 /cl -x。', 'Send /cl -x on its own.');
      if (this.handled(request)) return duplicate;
      if (!this.guarded(scope)) return say('当前没有待发截图。', 'No pending screenshots.');
      this.changeRoute(scope, request, () => {});
      return say('已取消待发截图，图片和说明均未提交。', 'Screenshot submission cancelled. No images or prompt were sent.');
    }
    const account = this.account(event);
    if (!account) this.cancelPreparation(scope);
    if (!account && !this.authorized.has(event.externalScopeId)) {
      return say('发 /lg -c 登录自己的 Codex 账号，再用 /th -c 查看云端会话。', 'Use /lg -c to sign in to your Codex account, then /th -c to list your Cloud threads.');
    }
    if (!account) return say('无法识别已登录的 Codex Cloud 账号。请用 /lg -c 登录，然后发 /th -c。', 'Cloud account identity is unavailable. Use /lg -c to sign in, then /th -c to list threads.');
    const owner = key(scope, account.identity);
    const reader = bindCloudModels(this.options.accountDirectory, account.personal);
    const binding = this.binding(owner, account);
    const draft = this.uploads.get(scope, binding);
    const guarded = this.guarded(scope);
    const lost = say('截图或确认码已失效。请重新发送截图，或用 /cl -x 取消后再发文字。',
      'Screenshots or confirmation expired. Resend the images or use /cl -x before sending text.');
    const route = this.route(scope);
    const waiting = route?.owner === owner && route.n === waitingForTask;
    const selected = route?.owner === owner && !waiting ? this.getChat(owner, route.n, !!account.personal) : undefined;
    const number = arg.trim() ? positiveNumber(arg.trim()) : selected?.n;
    const noSession = say('没有找到这个云端会话。用 /cloud list 查看编号，或用 /cloud new <任务> 新建。', 'Cloud session not found. Use /cloud list or /cloud new <prompt>.');
    const label = (s: Chat['state']) => ({ imported: say('桥接器尚无回合记录', 'no turn recorded by the bridge'), running: say('等待云端回复', 'awaiting Cloud reply'), done: say('已完成', 'completed'), failed: say('失败', 'failed'), interrupted: say('结果待核对', 'outcome unknown') })[s];
    const waitingStatus = say('已切到云端，请发送第一条文字任务。', 'Switched to Cloud. Send the first text task.');
    if (action === 'status' && !arg) {
      const preparing = this.preparing.get(scope);
      if (preparing && !preparing.signal.aborted) {
        return say('正在核对云端账号与任务参数，尚未提交。', 'Checking Cloud login and task options. No task submitted yet.')
          + (draft ? say('取消截图用 /cl -x。', ' Cancel the screenshots with /cl -x.') : '');
      }
      if (guarded && route?.owner === owner) return draft ? uploadPreview(draft, say) : lost;
    }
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
      case 'models':
      case 'model': {
        if (hasMedia || arg.trim() || command?.literal) return modelUsage(say);
        if (!reader || !request) return modelLoginHint(say);
        if (action === 'model' && !selected?.thread) {
          return say('请先用 /o -c <编号> 选择云端会话。', 'Select a Cloud thread first with /o -c <number>.');
        }
        const controller = new AbortController();
        this.controllers.add(controller);
        const signal = controller.signal;
        const changed = say('账号或会话改变，请重新查询。', 'The account or session changed. Check again.');
        const current = () => !signal.aborted && this.sameAccount(event, account)
          && (action === 'models' || (this.route(scope)?.owner === owner && this.route(scope)?.n === selected.n));
        try {
          if (action === 'model') {
            const settings = await reader.settings(selected.thread, signal);
            return current() ? formatSettings(selected.n, settings, say) : changed;
          }
          const [catalog, cli] = await Promise.all([
            reader.models(signal), (this.options.inspectCli ?? inspectCloudExec)(this.options.bin),
          ]);
          return current() ? formatCatalog(catalog, cli, say) : changed;
        } catch (error) { return current() ? modelReadError(error, say) : changed; }
        finally { this.controllers.delete(controller); }
      }
      case 'list':
        return this.listSessions(event, owner, account, command!, label);
      case 'status':
      case 'result':
      case 'open': {
        if (waiting && !arg.trim() && (action === 'status' || action === 'result')) return waitingStatus;
        if (action === 'status' && !arg && !selected) return say('当前未选中此账号的云端会话。用 /cloud list 查看。', 'No Cloud session selected for this account. Use /cloud list.');
        const chat = number && this.getChat(owner, number, !!account.personal);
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
      case 'confirm':
      case 'reply': break;
      default:
        return say('用 /cloud help 查看云端会话命令。', 'Use /cloud help for Cloud commands.');
    }
    const confirming = action === 'confirm';
    const explicitNew = command?.action === 'new';
    const previous = explicitNew ? null : draft;
    const staging = hasMedia || command?.imageRequested || (!!previous && !confirming);
    if (command?.cloudOptionError) {
      if (['--env', '-e'].includes(command.cloudOptionError)) {
        return say('仅新建时可指定一次环境。用 /nc -e <环境ID> <任务>。', 'Specify the environment once on a new task with /nc -e <environment-id> <prompt>.');
      }
      if (['--image', '-i'].includes(command.cloudOptionError)) {
        return say('请只写一次 -i，再从微信发送截图。', 'Use -i once, then send the screenshots in WeChat.');
      }
      if (action === 'reply' && ['--model', '-m'].includes(command.cloudOptionError)) {
        return say('已有云端会话沿用保存的模型。请用 /nc -m <模型> <任务> 新建会话。',
          'Resume keeps the saved model. Start a new Cloud thread with /nc -m <model> <task>.');
      }
      return modelUsage(say);
    }
    if (command?.environmentError || (command?.environmentId && !arg.trim() && !staging)
      || (environmentId && !/^[a-z0-9][a-z0-9._-]{0,255}$/i.test(environmentId) && (explicitNew || waiting))) {
      return say('用 /nc -e <环境ID> <任务> 指定云端环境。', 'Use /nc -e <environment-id> <prompt>.');
    }
    if (!request) return say('缺少微信消息标识，未提交任务。', 'Missing WeChat message identifier. No task was submitted.');
    if (this.handled(request)) return duplicate;
    if (this.preparing.has(scope) || this.pending(scope)) return say('当前私聊有云端请求正在进行。用 /cloud status 查看。', 'A Cloud request is already in progress in this chat. Use /cloud status.');
    if (confirming) {
      if (hasMedia || !draft?.code || arg.trim() !== draft.code || command?.literal) return lost;
      if (route?.owner !== owner || route.n !== draft.n || selected?.thread !== draft.threadId) {
        this.cancelPreparation(scope);
        return lost;
      }
      action = 'reply';
      arg = draft.prompt;
      environmentId = draft.environmentId;
    } else if (guarded && !draft && !explicitNew && !hasMedia && !command?.imageRequested && route?.owner === owner) {
      return lost;
    }
    if (waiting && action === 'reply') action = 'new';
    const selection: CloudSelection = {
      model: command?.cloudModel ?? previous?.model,
      effort: command?.cloudEffort ?? previous?.effort,
    };
    const changingSettings = !!(selection.model || selection.effort);
    if (changingSettings) {
      if ((selection.model && (!validCloudModel(selection.model) || action !== 'new'))
        || (selection.effort && !validCloudEffort(selection.effort))
        || (action === 'new' && !selection.model) || (!arg.trim() && !staging)) return modelUsage(say);
      if (!reader) return modelLoginHint(say);
    }
    const arm = explicitNew && !arg.trim() && !staging && !command.literal;
    if (!arm && !arg.trim() && !staging) return say('请发送文字任务。', 'Please send a text prompt.');
    if (action === 'reply' && !selected) {
      return route && route.owner !== owner
        ? say('Codex 登录账号已改变。请用 /cloud list 选择当前账号的会话，或 /cloud local 返回。', 'The Codex account changed. Use /cloud list to select a session or /cloud local to return.')
        : noSession;
    }
    if (action === 'reply' && !['done', 'imported'].includes(selected.state) && (!selected.thread || selected.confirmed !== selected.run)) {
      return say('上一次提交未确认成功。请先在 Codex Cloud 核对。已有 UUID 时，输入 /cloud open ' + selected.n + ' 后可继续。否则请显式新建会话。',
        'The last submission did not complete successfully. Check Codex Cloud first. If a UUID was received, use /cloud open ' + selected.n + ' to continue. Otherwise start a new session explicitly.');
    }
    if (arm) {
      return this.changeRoute(scope, request, () => this.select(scope, owner, waitingForTask)) ? waitingStatus : duplicate;
    }
    const expectedThread = action === 'reply' ? selected.thread : null;
    if (staging) {
      // Record the message before asking for consent. Even an interrupted or
      // invalid attachment must not turn a later caption into a text-only task.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        if (explicitNew) this.select(scope, owner, waitingForTask);
        this.db.prepare('INSERT OR IGNORE INTO upload_guards(scope) VALUES(?)').run(scope);
        this.db.prepare('INSERT INTO route_requests(request) VALUES(?)').run(request);
        this.db.exec('COMMIT');
      } catch (error) { this.db.exec('ROLLBACK'); throw error; }
      this.pendingLocalSwitches.delete(scope);
      if (explicitNew) this.cancelPreparation(scope);
      const env = action === 'new' ? (previous ? previous.environmentId : environmentId) : undefined;
      const project = action === 'new' && !env ? cloudProject(this.options.cwd) : undefined;
      if (action === 'new' && !env && (!project || (previous && previous.project !== project))) {
        this.cancelPreparation(scope);
        return say('无法确认云端项目，未上传。请用 /nc -e <环境ID> -i 指定环境并重发。', 'Cannot verify the Cloud project. Use /nc -e <environment-id> -i and resend.');
      }
      try {
        const staged = this.uploads.stage(scope, {
          binding, account: cloudAccountLabel(account.identity, !account.personal, say),
          n: action === 'new' ? waitingForTask : selected.n, threadId: expectedThread ?? undefined,
          environmentId: env, project, ...selection,
        }, event, arg, previous);
        return uploadPreview(staged, say);
      } catch (error) {
        this.cancelPreparation(scope);
        return describeError(error instanceof CloudImageError ? error.code : 'image', english);
      }
    }
    let images: CloudImage[] | undefined;
    if (confirming || changingSettings) {
      const controller = new AbortController();
      const signal = controller.signal;
      this.preparing.set(scope, controller);
      this.controllers.add(controller);
      const changed = say('账号或目标已改变，未提交任务。请核对 /st。', 'The account or destination changed. No task sent. Check /st.');
      const current = () => !signal.aborted && this.sameAccount(event, account)
        && (!confirming || this.uploads.get(scope, binding) === draft);
      try {
        const cli = await (this.options.inspectCli ?? inspectCloudExec)(this.options.bin);
        if (!current()) return changed;
        if (!cli.cloud || (!expectedThread && environmentId && !cli.cloudEnvironment)
          || (confirming && !(expectedThread ? cli.cloudResumeImages : cli.cloudImages))
          || (selection.model && !cli.cloudModel)
          || (selection.effort && !(expectedThread ? cli.cloudResumeEffort : cli.cloudEffort))) {
          throw new CloudTurnError('unsupported_cli');
        }
        if (confirming) images = await prepareCloudImages(draft.images, arg, signal);
        if (!current()) return changed;
        if (changingSettings || (reader && confirming && expectedThread)) {
          const problem = await validateCloudSelection(reader, selection, expectedThread, confirming, signal, say);
          if (!current()) return changed;
          if (problem) return problem + '\n' + say('任务未提交。', 'No task was sent.');
        }
        if (confirming && draft.project && cloudProject(this.options.cwd) !== draft.project) return lost;
      } catch (error) {
        if (!current()) return changed;
        if (error instanceof CloudImageError || error instanceof CloudTurnError) return describeError(error.code, english);
        return modelReadError(error, say) + '\n' + say('任务未提交。', 'No task was sent.');
      } finally {
        this.preparing.delete(scope);
        this.controllers.delete(controller);
        if (confirming && this.uploads.get(scope, binding) === draft) this.uploads.clear(scope);
      }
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
      this.db.prepare('DELETE FROM upload_guards WHERE scope=?').run(scope);
      this.db.exec('COMMIT');
      this.cancelPreparation(scope);
      if (action === 'new') this.pendingLocalSwitches.delete(scope);
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }

    const controller = new AbortController();
    this.controllers.add(controller);
    let observed = expectedThread;
    let identityVerified = false;
    const recordThread = (id: string) => {
      if (controller.signal.aborted) throw Object.assign(new Error('Bridge shutting down'), { code: 'interrupted' });
      if (!uuidPattern.test(id) || (observed && id !== observed)) throw new Error('Invalid Cloud thread identity');
      if (!identityVerified && !this.sameAccount(event, account)) {
        throw Object.assign(new Error('Cloud account changed during submission'), { code: 'auth' });
      }
      identityVerified = true;
      observed = id;
      this.db.prepare('UPDATE chats SET thread=? WHERE owner=? AND n=?').run(id, owner, n);
    };
    try {
      // A delegated image must use the same file login shown at consent.
      // This does not grant directory access to a shared-host DM.
      const login = account.personal ?? (images && this.options.delegatedAuthPath
        ? { authPath: this.options.delegatedAuthPath, codexHome: path.dirname(this.options.delegatedAuthPath) } : null);
      const result = await (this.options.run ?? runCloudTurn)({
        bin: this.options.bin, cwd: this.options.cwd, prompt: arg, signal: controller.signal, onThreadStarted: recordThread,
        ...(login ? { authPath: login.authPath, codexHome: login.codexHome, expectedIdentity: account.identity } : {}),
        ...(expectedThread ? {threadId: expectedThread} : {environmentId}),
        ...(images ? { images, imageRoot: this.imageRoot } : {}),
        ...(changingSettings ? selection : {}),
      });
      recordThread(result.threadId);
      if (!result.text?.trim()) throw new Error('No Cloud reply');
      this.db.prepare("UPDATE runs SET state='done', reply=? WHERE id=?").run(result.text, runId);
      const receipt = changingSettings && this.sameAccount(event, account)
        ? await selectionReceipt(reader, selection, result.threadId, controller.signal, say) : '';
      if (controller.signal.aborted || !this.sameAccount(event, account)) return say('云端请求已结束。切回提交时的账号后用 /cloud result 查看。', 'The Cloud request finished. Switch back to its account and use /cloud result.');
      const current = action === 'new' ? this.route(scope) : null;
      const followup = current?.owner === owner && current.n === n
        ? say('。直接发文字可继续此云端会话。', '. Send plain text to continue this Cloud session.') : '';
      return say(`云端会话 #${n}`, `Cloud #${n}`) + followup + (receipt ? '\n' + receipt : '') + '\n' + result.text;
    } catch (err) {
      const code = controller.signal.aborted ? 'interrupted' : typeof err === 'object' && err && 'code' in err ? String(err.code) : 'failed';
      if (!controller.signal.aborted) this.db.prepare("UPDATE runs SET state=?,error=? WHERE id=?").run(
        ['timeout', 'interrupted', 'protocol', 'output_limit'].includes(code) ? 'interrupted' : 'failed', safeCode(code), runId);
      return say(`云端会话 #${n}：`, `Cloud #${n}: `) + describeError(code, english) + '\n/st -c ' + n;
    } finally { this.controllers.delete(controller); }
  }

  private savedNumbers(owner: string, includeDirectory: boolean): number[] {
    return this.db.prepare(`SELECT c.n FROM chats c LEFT JOIN directory_chats d ON d.owner=c.owner AND d.n=c.n
      WHERE c.owner=? AND (? OR d.n IS NULL) ORDER BY c.n DESC LIMIT 30`).all(owner, Number(includeDirectory)).map(row => Number(row.n));
  }

  private importDirectoryPage(owner: string, items: readonly DirectoryItem[]): Map<number, string> {
    const lookup = this.db.prepare('SELECT n FROM chats WHERE owner=? AND thread=? COLLATE NOCASE ORDER BY n LIMIT 1');
    const insert = this.db.prepare('INSERT INTO chats(owner,n,thread,title) VALUES(?,?,?,?)');
    const mark = this.db.prepare('INSERT INTO directory_chats(owner,n) VALUES(?,?)');
    const update = this.db.prepare(`UPDATE chats SET title=? WHERE owner=? AND n=?
      AND EXISTS(SELECT 1 FROM directory_chats WHERE owner=chats.owner AND n=chats.n)`);
    const titles = new Map<number, string>();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let next = Number(this.db.prepare('SELECT COALESCE(MAX(n),0)+1 AS n FROM chats WHERE owner=?').get(owner).n);
      for (const item of items) {
        if (!uuidPattern.test(item.threadId) || typeof item.title !== 'string') throw new Error('Invalid directory metadata');
        const id = item.threadId.toLowerCase();
        const title = [...item.title.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()].slice(0, 96).join('');
        const existing = lookup.get(owner, id);
        const n = existing ? Number(existing.n) : next++;
        if (existing) {
          update.run(title, owner, n);
        } else {
          insert.run(owner, n, id, title);
          mark.run(owner, n);
        }
        titles.set(n, title);
      }
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return titles;
  }

  private async listSessions(event: InboundTextEvent, owner: string, account: Account, command: NonNullable<ReturnType<typeof parseBridgeCommand>>,
    label: (state: Chat['state']) => string): Promise<string> {
    const say = this.say(event);
    const direction = command.nestedAction;
    if (command.literal || command.tailText.trim() || (direction && !['next', 'prev'].includes(direction))) {
      return say('用 /th -c 查看云端会话，翻页用 /th -c next 或 /th -c prev。', 'Use /th -c to list Cloud sessions, then /th -c next or /th -c prev.');
    }
    const scope = this.scope(event);
    const render = (numbers: number[], titles?: Map<number, string>) => {
      const route = this.route(scope);
      return numbers.map(n => {
        const chat = this.getChat(owner, n, !!account.personal)!;
        const star = route?.owner === owner && route.n === n ? ' *' : '';
        return say('云端 #', 'Cloud #') + n + star + '  ' + label(chat.state) + '  ' + ((titles?.get(n) ?? chat.title) || say('无标题', 'Untitled'));
      }).join('\n');
    };
    const saved = () => render(this.savedNumbers(owner, !!account.personal)) ||
      say('此私聊暂无云端会话。用 /nc 开始。', 'No Cloud sessions in this chat. Use /nc to start.');
    const directory = this.options.accountDirectory;
    if (!directory || !account.personal || !this.requestId(event, scope)) {
      if (direction) return say('当前仅可查看此私聊登记的会话。用 /th -c 返回列表。', 'Only sessions registered in this chat are available. Use /th -c.');
      return saved() + (directory && !account.personal ? '\n' + say('用 /cloud login 登录个人账号后可查看账号目录。', 'Use /cloud login to see your personal account directory.') : '');
    }
    if (this.listing.has(owner)) return say('云端目录正在加载，请等待当前列表。', 'The Cloud directory is loading.');
    const position = this.directoryPages.get(owner);
    if (direction && !position) return say('请先发 /th -c 打开目录首页。', 'Open the first directory page with /th -c.');
    if (direction === 'next' && !position?.next) return say('已经是最后一页。用 /th -c 刷新。', 'Already on the last page. Use /th -c to refresh.');
    if (direction === 'prev' && !position?.back.length) return say('已经是第一页。', 'Already on the first page.');
    const cursor = direction === 'next' ? position!.next : direction === 'prev' ? position!.back.at(-1) ?? null : null;
    const back = direction === 'next' ? [...position!.back, position!.cursor] : direction === 'prev' ? position!.back.slice(0, -1) : [];
    const controller = new AbortController();
    this.controllers.add(controller);
    this.listing.add(owner);
    const interrupted = () => controller.signal.aborted || this.drainingRoutes || this.scope(event) !== scope || !this.sameAccount(event, account);
    const paused = say('云端目录未显示，请核对当前登录后重新发送 /th -c。', 'Directory withheld. Check the current login and send /th -c again.');
    try {
      if (interrupted()) return paused;
      const page = await directory.list({expectedIdentity: account.identity, authPath: account.personal.authPath, limit: 20, cursor, signal: controller.signal});
      if (interrupted()) return paused;
      // A simultaneous local creation may already be in the directory before the runner receives its UUID.
      const unknown = this.db.prepare(`SELECT 1 FROM chats c JOIN runs r ON r.owner=c.owner AND r.n=c.n
        WHERE c.owner=? AND c.thread IS NULL AND r.state='running' LIMIT 1`).get(owner);
      if (unknown) return say('本私聊正在获取新会话编号，请稍后再发 /th -c。', 'Waiting for the new Cloud thread identifier. Refresh with /th -c shortly.') + '\n' + saved();
      const titles = this.importDirectoryPage(owner, page.items);
      const numbers = [...titles.keys()];
      this.directoryPages.set(owner, {cursor, back, next: page.nextCursor});
      const lines = [say('账号云端目录', 'Account Cloud directory') + ' · ' + (back.length + 1),
        render(numbers, titles) || say('此页暂无云端会话。', 'No Cloud sessions on this page.')];
      if (!back.length) {
        const local = this.savedNumbers(owner, false).filter(n => !numbers.includes(n));
        if (local.length) lines.push(say('此私聊另有登记', 'Also registered in this chat'), render(local));
      }
      if (back.length) lines.push('/th -c prev');
      if (page.nextCursor) lines.push('/th -c next');
      if (numbers.length) lines.push(say('续聊用 /o -c 编号', 'Resume with /o -c <number>'));
      return lines.join('\n');
    } catch (error) {
      if (interrupted()) return paused;
      if ((error as {code?: unknown} | null)?.code === 'auth') {
        return say('云端登录已失效。发 /lg -c -out 后用 /lg -c 重新登录，再发 /th -c。此私聊已有的登记如下。',
          'Cloud sign-in needs attention. Send /lg -c -out, sign in with /lg -c, then retry /th -c. Saved sessions follow.') + '\n' + saved();
      }
      return say('无法读取账号云端目录。以下是此私聊已有的登记。', 'Unable to load the account Cloud directory. Showing saved sessions for this chat.') + '\n' + saved();
    } finally {
      this.controllers.delete(controller);
      this.listing.delete(owner);
    }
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
      this.db.prepare('DELETE FROM upload_guards WHERE scope=?').run(scope);
      if (request) this.db.prepare('INSERT INTO route_requests(request) VALUES(?)').run(request);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    this.cancelPreparation(scope);
    this.pendingLocalSwitches.delete(scope);
    return true;
  }

  private pending(scope: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM runs WHERE scope=? AND state='running'").get(scope));
  }
}

function safeCode(code: string) {
  return ['timeout','interrupted','needs_input','auth','environment','failed','protocol','output_limit','launch','unsupported_cli','image','image_limit','selection'].includes(code) ? code : 'failed';
}

function describeError(code: string, english: boolean): string {
  const descriptions: Record<string, [string,string]> = {
    selection: ['云端未接受模型或推理强度。用 /ms -c 查看可选项，并核对云端会话。', 'Cloud rejected the model or effort. Check /ms -c and the Cloud thread.'],
    image: ['附件和说明均未提交。请重发静态 PNG 或 JPEG 截图，或用 /cl -x 取消。', 'Attachments were not submitted. Resend static PNG or JPEG screenshots, or cancel with /cl -x.'],
    image_limit: ['附件和说明均未提交。最多 4 张，请压缩截图或缩短说明后重发，或用 /cl -x 取消。', 'Attachments were not submitted. Send up to 4 smaller images or a shorter prompt, or cancel with /cl -x.'],
    timeout: ['等待云端回复超时，请先在 Codex Cloud 核对进度。', 'Timed out waiting for Cloud. Check Codex Cloud before resubmitting.'],
    interrupted: ['本机已停止等待，云端任务可能仍在运行。', 'Local waiting stopped. The Cloud task may still be running.'],
    needs_input: ['云端需要批准或补充输入。请先到 Codex Cloud 处理。', 'Cloud needs approval or input. Open Codex Cloud to continue.'],
    auth: ['请检查当前 ChatGPT 登录是否有 Codex Cloud 权限。', 'Check that the current ChatGPT login can access Codex Cloud.'],
    environment: ['请检查云端环境标识、GitHub 仓库连接和当前账号的环境权限。', 'Check the saved Cloud environment, GitHub repository connection, and account permissions.'],
    unsupported_cli: ['当前 Codex CLI 不支持所需云端参数。请更新 CLI 或设置 CODEX_REAL_BIN，检查 codex exec --help 后重启服务。', 'This Codex CLI lacks the required Cloud options. Update Codex or set CODEX_REAL_BIN, check codex exec --help, then restart the service.'],
    launch: ['无法启动 Codex CLI，请检查版本和路径。', 'Unable to launch the Codex CLI. Check its version and path.'],
    failed: ['未取得成功答复。请用 /cloud status 并在 Codex Cloud 核对任务。', 'No successful reply received. Use /cloud status and check Codex Cloud.'],
    protocol: ['无法确认云端会话或回复。请先到 Codex Cloud 核对。', 'Could not confirm the Cloud session or reply. Check Codex Cloud.'],
    output_limit: ['云端输出超过接收上限。请到 Codex Cloud 查看。', 'Cloud output exceeded the receiving limit. Check Codex Cloud.'],
  };
  return descriptions[safeCode(code)][english ? 1 : 0];
}
