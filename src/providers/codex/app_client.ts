import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { normalizeApprovalsReviewer } from '../../core/permissions_mode.js';
import type { ApprovalsReviewer } from '../../types/core.js';
import { redactVoiceDebug, writeSequencedStderrLine } from '../../core/sequenced_stderr.js';
import { readCodexAccountIdentity } from './auth_state.js';
import { createCodexCliLaunchSpec } from './cli_command.js';
import { CodexTurnControl } from './turn_control.js';
import { ThreadUsageMeter } from './thread_usage.js';
import type {
  ProviderAppInfo,
  ProviderApprovalRequest,
  ProviderMcpServerStatus,
  ProviderMcpOauthLoginResult,
  ProviderPluginDetail,
  ProviderPluginInstallResult,
  ProviderPluginLoadError,
  ProviderPluginMarketplace,
  ProviderPluginsListResult,
  ProviderPluginSummary,
  ProviderSkillError,
  ProviderSkillInfo,
  ProviderPluginAppSummary,
  ProviderPluginSkillSummary,
  ProviderSkillsListResult,
  ProviderSkillToolDependency,
  ProviderThreadCompactResult,
  ProviderUsageReport,
  ProviderUsageWindow,
  ProviderThreadListResult,
  ProviderThreadGoal,
  ProviderThreadStartResult,
  ProviderThreadSummary,
  ProviderTurnProgress,
  ProviderTurnResult,
} from '../../types/provider.js';

const APP_SERVER_CONNECT_TIMEOUT_MS = 20_000;

interface CodexAppLogger {
  debug?: (message: string) => void;
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
}

interface CodexClientInfo {
  name: string;
  title: string;
  version: string;
}

interface CodexModelInfo {
  inputModalities?: string[];
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  supportedReasoningEfforts: string[];
  defaultReasoningEffort: string | null;
}

interface CodexAppRateLimitsResponse {
  rateLimits?: CodexAppRateLimitSnapshot | null;
  rateLimitsByLimitId?: Record<string, CodexAppRateLimitSnapshot> | null;
}

interface CodexAppRateLimitSnapshot {
  limitId?: string | null;
  limitName?: string | null;
  planType?: string | null;
  primary?: CodexAppRateLimitWindow | null;
  secondary?: CodexAppRateLimitWindow | null;
  credits?: CodexAppCreditsSnapshot | null;
}

interface CodexAppRateLimitWindow {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface CodexAppCreditsSnapshot {
  balance?: string | null;
  hasCredits?: boolean | null;
  unlimited?: boolean | null;
}

interface CodexAppSkillToolDependency {
  type?: string | null;
  value?: string | null;
  command?: string | null;
  description?: string | null;
  transport?: string | null;
  url?: string | null;
}

interface CodexAppSkillInterface {
  displayName?: string | null;
  defaultPrompt?: string | null;
  shortDescription?: string | null;
  brandColor?: string | null;
}

interface CodexAppSkillMetadata {
  name?: string | null;
  description?: string | null;
  enabled?: boolean | null;
  path?: string | null;
  scope?: string | null;
  shortDescription?: string | null;
  interface?: CodexAppSkillInterface | null;
  dependencies?: {
    tools?: CodexAppSkillToolDependency[] | null;
  } | null;
}

interface CodexAppSkillErrorInfo {
  path?: string | null;
  message?: string | null;
}

interface CodexAppSkillsListEntry {
  cwd?: string | null;
  errors?: CodexAppSkillErrorInfo[] | null;
  skills?: CodexAppSkillMetadata[] | null;
}

interface CodexAppPluginInterface {
  brandColor?: string | null;
  capabilities?: string[] | null;
  category?: string | null;
  defaultPrompt?: string[] | null;
  developerName?: string | null;
  displayName?: string | null;
  longDescription?: string | null;
  shortDescription?: string | null;
  websiteUrl?: string | null;
}

interface CodexAppPluginSourceLocal {
  type?: 'local' | string | null;
  path?: string | null;
}

interface CodexAppPluginSourceMarketplace {
  type?: 'marketplace' | string | null;
  marketplaceName?: string | null;
}

type CodexAppPluginSource = CodexAppPluginSourceLocal | CodexAppPluginSourceMarketplace | null;

interface CodexAppPluginSummary {
  id?: string | null;
  name?: string | null;
  installed?: boolean | null;
  enabled?: boolean | null;
  installPolicy?: string | null;
  authPolicy?: string | null;
  interface?: CodexAppPluginInterface | null;
  source?: CodexAppPluginSource;
}

interface CodexAppPluginMarketplace {
  name?: string | null;
  path?: string | null;
  interface?: {
    displayName?: string | null;
  } | null;
  plugins?: CodexAppPluginSummary[] | null;
}

interface CodexAppMarketplaceLoadError {
  marketplacePath?: string | null;
  message?: string | null;
}

interface CodexAppPluginListResponse {
  featuredPluginIds?: string[] | null;
  marketplaceLoadErrors?: CodexAppMarketplaceLoadError[] | null;
  marketplaces?: CodexAppPluginMarketplace[] | null;
}

interface CodexAppPluginAppSummary {
  id?: string | null;
  name?: string | null;
  needsAuth?: boolean | null;
  description?: string | null;
  installUrl?: string | null;
}

interface CodexAppPluginSkillInterface {
  displayName?: string | null;
}

interface CodexAppPluginSkillSummary {
  name?: string | null;
  path?: string | null;
  description?: string | null;
  enabled?: boolean | null;
  shortDescription?: string | null;
  interface?: CodexAppPluginSkillInterface | null;
}

interface CodexAppPluginDetail {
  summary?: CodexAppPluginSummary | null;
  marketplaceName?: string | null;
  marketplacePath?: string | null;
  description?: string | null;
  apps?: CodexAppPluginAppSummary[] | null;
  mcpServers?: string[] | null;
  skills?: CodexAppPluginSkillSummary[] | null;
}

interface CodexAppPluginInstallResponse {
  authPolicy?: string | null;
  appsNeedingAuth?: CodexAppPluginAppSummary[] | null;
}

interface CodexAppInfo {
  id?: string | null;
  name?: string | null;
  description?: string | null;
  installUrl?: string | null;
  isAccessible?: boolean | null;
  isEnabled?: boolean | null;
  pluginDisplayNames?: string[] | null;
  appMetadata?: {
    categories?: string[] | null;
    developer?: string | null;
  } | null;
  branding?: {
    developer?: string | null;
  } | null;
}

interface CodexAppMcpServerStatus {
  name?: string | null;
  isEnabled?: boolean | null;
  authStatus?: string | null;
  resourceTemplates?: unknown[] | null;
  resources?: unknown[] | null;
  tools?: Record<string, unknown> | null;
}

interface CodexAppMcpOauthLoginResponse {
  authorizationUrl?: string | null;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (error: Error) => void;
}

interface PendingApproval {
  rpcId: string;
  rpcResponseId: string | number;
  transportKind: 'v2_command' | 'v2_file_change' | 'v2_permissions' | 'legacy_exec' | 'legacy_apply_patch';
  request: ProviderApprovalRequest;
}

interface ApprovedExecution {
  requestId: string;
  kind: ProviderApprovalRequest['kind'];
  threadId: string;
  turnId: string | null;
  itemId: string | null;
  command: string | null;
  approvedAt: number;
  lastSignalAt: number;
  lastSignalKind: string;
  signalCount: number;
  completedAt: number | null;
  lastObservedTurnSnapshotKey: string | null;
}

interface ProgressState {
  commentaryText: string;
  finalAnswerText: string;
  sawAssistantActivity: boolean;
  lastAssistantActivityAt: number;
}

type CodexAppServerTransport = 'auto' | 'websocket' | 'stdio';

interface CodexAppClientOptions {
  codexCliBin: string;
  codexCliArgs?: string[];
  launchCommand?: string | null;
  autolaunch?: boolean;
  modelCatalog?: CodexModelInfo[];
  modelCatalogMode?: 'merge' | 'overlay-only';
  enabledFeatures?: string[];
  clientInfo?: CodexClientInfo;
  spawnImpl?: typeof spawn;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  webSocketFactory?: (url: string) => WebSocket;
  appServerTransport?: CodexAppServerTransport | string | null;
  platform?: NodeJS.Platform;
  logger?: CodexAppLogger;
  turnPollSleep?: (ms: number) => Promise<void>;
  turnPollNow?: () => number;
}

export interface CodexTextTurnInput {
  type: 'text';
  text: string;
  text_elements: [];
}

export interface CodexLocalImageTurnInput {
  type: 'localImage';
  path: string;
}

export type CodexTurnInput = CodexTextTurnInput | CodexLocalImageTurnInput | { type: 'audio'; url: string };

export class CodexAppClient extends EventEmitter {
  codexCliBin: string;

  codexCliArgs: string[];

  launchCommand: string | null;

  autolaunch: boolean;

  modelCatalog: CodexModelInfo[];

  modelCatalogMode: 'merge' | 'overlay-only';

  enabledFeatures: string[];

  clientInfo: CodexClientInfo;

  spawnImpl: typeof spawn;

  private readonly processOptions: { env?: NodeJS.ProcessEnv; cwd?: string };

  webSocketFactory: (url: string) => WebSocket;

  appServerTransport: CodexAppServerTransport;

  platform: NodeJS.Platform;

  logger: CodexAppLogger;

  turnPollSleep: (ms: number) => Promise<void>;

  turnPollNow: () => number;

  child: ChildProcess | null;

  socket: WebSocket | null;

  transportKind: 'websocket' | 'stdio' | null;

  stdioLineParts: Buffer[];

  pending: Map<string, PendingRequest>;

  pendingApprovals: Map<string, PendingApproval>;

  approvedExecutions: Map<string, ApprovedExecution>;

  requestId: number;

  port: number | null;

  connected: boolean;

  runningVersion: string | null = null;

  // Only observations from the current app-server connection, never a requested value.
  private readonly threadReviewers = new Map<string, ApprovalsReviewer | null>();
  // Before its first turn a thread may not have a resumable rollout.
  private readonly freshPermissions = new Map<string, { approvalPolicy: unknown; sandbox: unknown }>();
  private readonly turnControls = new Set<CodexTurnControl>();
  private readonly threadUsage = new ThreadUsageMeter();
  private connectionLifetime = new AbortController();

  get connectionSignal(): AbortSignal {
    return this.connectionLifetime.signal;
  }

  private invalidateConnection() {
    // The same client object can reconnect to a different app-server process.
    this.connectionLifetime.abort();
    this.connectionLifetime = new AbortController();
    this.threadUsage.clear();
    this.threadReviewers.clear();
    this.freshPermissions.clear();
    this.discardApprovals();
    for (const control of this.turnControls) control.disconnect();
    this.turnControls.clear();
  }

  // An approval belongs to a single connection. Dropping it also removes the
  // corresponding prompt from the active DM without sending a decision.
  private discardApprovals(threadId?: string, turnId?: string) {
    for (const [id, pending] of this.pendingApprovals) {
      const { request } = pending;
      if (threadId !== undefined && request.threadId !== threadId) continue;
      if (turnId !== undefined && request.turnId !== turnId) continue;
      this.pendingApprovals.delete(id);
      for (const control of this.turnControls) control.approvalResolved(request);
    }
  }

  startPromise: Promise<void> | null;

  childStartError: Error | null;

  childStderrTail: string[];

  constructor({
    codexCliBin,
    codexCliArgs = [],
    launchCommand = null,
    autolaunch = false,
    modelCatalog = [],
    modelCatalogMode = 'merge',
    enabledFeatures = [],
    clientInfo = {
      name: 'codexbridge',
      title: 'CodexBridge',
      version: '0.1.0',
    },
    spawnImpl = spawn,
    env,
    cwd,
    webSocketFactory = (url) => new WebSocket(url),
    appServerTransport = normalizeCodexAppServerTransport(process.env.CODEX_APP_SERVER_TRANSPORT),
    platform = process.platform,
    logger = createNoopLogger(),
    turnPollSleep = sleep,
    turnPollNow = () => Date.now(),
  }: CodexAppClientOptions) {
    super();
    this.codexCliBin = codexCliBin;
    this.codexCliArgs = normalizeStringList(codexCliArgs);
    this.launchCommand = launchCommand;
    this.autolaunch = autolaunch;
    this.modelCatalog = modelCatalog;
    this.modelCatalogMode = modelCatalogMode;
    this.enabledFeatures = normalizeFeatureList(enabledFeatures);
    this.clientInfo = clientInfo;
    this.spawnImpl = spawnImpl;
    this.processOptions = { env, cwd };
    this.webSocketFactory = webSocketFactory;
    this.appServerTransport = normalizeCodexAppServerTransport(appServerTransport);
    this.platform = platform;
    this.logger = logger;
    this.turnPollSleep = turnPollSleep;
    this.turnPollNow = turnPollNow;

    this.child = null;
    this.socket = null;
    this.transportKind = null;
    this.stdioLineParts = [];
    this.pending = new Map();
    this.pendingApprovals = new Map();
    this.approvedExecutions = new Map();
    this.requestId = 0;
    this.port = null;
    this.connected = false;
    this.startPromise = null;
    this.childStartError = null;
    this.childStderrTail = [];
  }

  logDebug(event: string, payload: unknown = null): void {
    try {
      this.logger.debug?.(`[codex-app] ${event} ${redactVoiceDebug(JSON.stringify(payload) ?? '')}`);
    } catch {
      this.logger.debug?.(`[codex-app] ${event}`);
    }
  }

  isConnected(): boolean {
    return this.connected;
  }

  isTransportConnected(): boolean {
    if (!this.connected) {
      return false;
    }
    if (this.transportKind === 'stdio') {
      return Boolean(this.child?.stdin?.writable);
    }
    return Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
  }

  async start(): Promise<void> {
    if (this.isTransportConnected()) {
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    const task = this.startServer().finally(() => {
      if (this.startPromise === task) {
        this.startPromise = null;
      }
    });
    this.startPromise = task;
    await task;
  }

  async stop(): Promise<void> {
    this.invalidateConnection();
    this.connected = false;
    this.socket?.close();
    this.socket = null;
    this.transportKind = null;
    this.stdioLineParts = [];
    this.childStartError = null;
    this.childStderrTail = [];
    const child = this.child;
    if (child && child.exitCode === null) {
      await terminateChildProcess(child, this.platform).catch(() => {});
    }
    this.child = null;
    this.approvedExecutions.clear();
    this.rejectPending(new Error('Codex app client stopped'));
  }

  async listThreads({
    limit = 20,
    cursor = null,
    searchTerm = null,
    archived = false,
  }: {
    limit?: number;
    cursor?: string | null;
    searchTerm?: string | null;
    archived?: boolean | null;
  } = {}): Promise<ProviderThreadListResult> {
    const result: any = await this.request('thread/list', {
      limit,
      cursor,
      sortKey: 'updated_at',
      searchTerm,
      archived: Boolean(archived),
    }, { timeoutMs: 30_000 });
    const rows = Array.isArray(result?.data) ? result.data : [];
    return {
      items: rows.map(mapThreadSummary),
      nextCursor: typeof result?.nextCursor === 'string' ? result.nextCursor : null,
    };
  }

  async readThread(threadId: string, includeTurns = false): Promise<ProviderThreadSummary | null> {
    const result: any = await this.request('thread/read', { threadId, includeTurns }, { timeoutMs: 10_000 });
    return result?.thread ? mapThread(result.thread, includeTurns) : null;
  }

  async archiveThread(threadId: string): Promise<void> {
    await this.request('thread/archive', { threadId }, { timeoutMs: 30_000 });
  }

  async unarchiveThread(threadId: string): Promise<void> {
    await this.request('thread/unarchive', { threadId }, { timeoutMs: 30_000 });
  }

  async startThread({
    cwd = null,
    title = null,
    model = null,
    serviceTier = null,
    sandboxMode = null,
    approvalPolicy = null,
    approvalsReviewer = null,
    configOverrides = null,
    ephemeral = null,
  }: {
    cwd?: string | null;
    title?: string | null;
    model?: string | null;
    serviceTier?: string | null;
    sandboxMode?: string | null;
    approvalPolicy?: string | null;
    approvalsReviewer?: ApprovalsReviewer | null;
    configOverrides?: Record<string, unknown> | null;
    ephemeral?: boolean | null;
  } = {}): Promise<ProviderThreadStartResult> {
    const requestPayload: Record<string, unknown> = {
      cwd,
      title,
      model,
      modelProvider: null,
      serviceTier,
      serviceName: null,
      baseInstructions: null,
      developerInstructions: null,
      personality: null,
      ephemeral,
      experimentalRawEvents: true,
      persistExtendedHistory: false,
    };
    if (typeof approvalPolicy === 'string' && approvalPolicy.trim()) {
      requestPayload.approvalPolicy = approvalPolicy;
    }
    if (typeof sandboxMode === 'string' && sandboxMode.trim()) {
      requestPayload.sandbox = sandboxMode;
    }
    if (configOverrides && Object.keys(configOverrides).length > 0) {
      requestPayload.config = configOverrides;
    }
    if (approvalsReviewer) requestPayload.approvalsReviewer = approvalsReviewer;
    const result: any = await this.request('thread/start', requestPayload, { timeoutMs: 30_000 });
    this.recordReviewer(result.thread.id, result.approvalsReviewer);
    this.freshPermissions.set(result.thread.id, { approvalPolicy: result.approvalPolicy, sandbox: result.sandbox?.type });
    return {
      threadId: String(result.thread.id),
      cwd: result.cwd ? String(result.cwd) : null,
      title: result.thread?.name ? String(result.thread.name) : null,
    };
  }

  async resumeThread({ threadId, permissions }: {
    threadId: string;
    permissions?: { approvalPolicy: string | null; sandboxMode: string | null; approvalsReviewer: ApprovalsReviewer | null };
  }): Promise<unknown> {
    const result = await this.request('thread/resume', {
      threadId,
      excludeTurns: true,
      cwd: null,
      approvalPolicy: permissions?.approvalPolicy ?? null,
      ...(permissions?.approvalsReviewer ? { approvalsReviewer: permissions.approvalsReviewer } : {}),
      baseInstructions: null,
      developerInstructions: null,
      config: null,
      sandbox: permissions?.sandboxMode ?? null,
      model: null,
      modelProvider: null,
      personality: null,
      experimentalRawEvents: true,
      persistExtendedHistory: false,
    }, { timeoutMs: 30_000 });
    this.recordReviewer(threadId, result?.thread?.id === threadId ? result.approvalsReviewer : null);
    return result;
  }

  private recordReviewer(threadId: string, reviewer: unknown): void {
    this.freshPermissions.delete(threadId);
    this.threadReviewers.delete(threadId);
    if (this.threadReviewers.size >= 256) {
      const oldest = this.threadReviewers.keys().next().value;
      this.freshPermissions.delete(oldest);
      this.threadReviewers.delete(oldest);
    }
    this.threadReviewers.set(threadId, normalizeApprovalsReviewer(reviewer));
  }

  private async confirmReviewer(threadId: string, expected: ApprovalsReviewer): Promise<void> {
    // A cold resume may fail for a stale thread. Let the normal recovery path handle that.
    if (!this.threadReviewers.has(threadId)) await this.resumeThread({ threadId });
    const current = this.threadReviewers.get(threadId);
    if (current === expected) return;
    if (current) {
      try {
        // An already loaded thread ignores overrides on resume. Update it without
        // sending the prompt, then check the server's notification or read it back.
        await this.request('thread/settings/update', {
          threadId, approvalsReviewer: expected,
        }, { timeoutMs: 15_000 });
        const needsConfirmation = () => this.threadReviewers.has(threadId)
          && this.threadReviewers.get(threadId) !== expected;
        // New threads have no resumable rollout until their first turn.
        if (needsConfirmation()) await this.waitForReviewerNotification(threadId, expected);
        // A close, archive or disconnect invalidates the pending check. Do not
        // reopen a thread the user has just closed to read its settings back.
        if (needsConfirmation()) await this.resumeThread({ threadId });
        if (this.threadReviewers.get(threadId) === expected) return;
      } catch {
        // Transport and policy errors can contain private data. Fail closed below.
      }
    }
    this.threadReviewers.delete(threadId);
    throw Object.assign(new Error('Codex could not confirm the requested approval reviewer. No prompt was sent.'), {
      code: 'CODEX_REVIEWER_UNCONFIRMED',
    });
  }

  private waitForReviewerNotification(threadId: string, expected: ApprovalsReviewer): Promise<void> {
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.off('notification', onNotification);
        resolve();
      };
      const onNotification = () => {
        if (!this.threadReviewers.has(threadId) || this.threadReviewers.get(threadId) === expected) finish();
      };
      const timer = setTimeout(finish, 250);
      this.on('notification', onNotification);
    });
  }

  async getThreadGoal(threadId: string, checkLoaded = true): Promise<ProviderThreadGoal | null> {
    const result: any = await this.request('thread/goal/get', {
      threadId,
    }, { timeoutMs: 10_000 });
    const goal = mapThreadGoal(result?.goal, threadId);
    if (checkLoaded && goal?.status === 'active') {
      // A stored active goal need not have a live thread after a restart.
      const list = await this.request('thread/loaded/list', {}, { timeoutMs: 5000 }).catch(() => null);
      if (Array.isArray(list?.data) && !list.nextCursor) goal.loaded = list.data.includes(threadId);
    }
    return goal;
  }

  async prepareGoalActivation(threadId: string, requested: {
    approvalPolicy: string | null; sandboxMode: string | null; approvalsReviewer: ApprovalsReviewer | null;
  }): Promise<boolean> {
    // A cold resume otherwise picks up the CLI defaults. Request only this
    // session's saved permissions and verify what the server actually applied.
    let permissions = this.freshPermissions.get(threadId);
    if (!permissions) {
      const result: any = await this.resumeThread({ threadId, permissions: requested });
      if (result?.thread?.id !== threadId) return false;
      permissions = { approvalPolicy: result.approvalPolicy, sandbox: result.sandbox?.type };
    }
    if (requested.approvalPolicy && permissions.approvalPolicy !== requested.approvalPolicy) return false;
    if (requested.sandboxMode && permissions.sandbox !== mapSandboxPolicy(requested.sandboxMode).type) return false;
    if (requested.approvalsReviewer) await this.confirmReviewer(threadId, requested.approvalsReviewer);
    return true;
  }

  async setThreadGoal({
    threadId,
    objective = null,
    status = null,
    tokenBudget,
    origin,
    suppressAutoTurn = false,
  }: {
    threadId: string;
    objective?: string | null;
    status?: string | null;
    tokenBudget?: number | null;
    origin?: 'user';
    suppressAutoTurn?: boolean;
  }): Promise<ProviderThreadGoal | null> {
    if (tokenBudget != null && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
      throw new Error('Invalid goal token budget');
    }
    const autoStartedTurnPromise = suppressAutoTurn
      ? this.captureNextTurnStartedForThread(threadId, 750)
      : Promise.resolve(null);
    const result: any = await this.request('thread/goal/set', {
      threadId,
      objective,
      status,
      ...(origin ? { origin } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    }, { timeoutMs: 15_000 });
    const autoStartedTurnId = await autoStartedTurnPromise;
    if (suppressAutoTurn && autoStartedTurnId) {
      try {
        await this.interruptTurn({ threadId, turnId: autoStartedTurnId });
      } catch (error) {
        this.logDebug('thread_goal_auto_turn_interrupt_failed', {
          threadId,
          turnId: autoStartedTurnId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    const saved = mapThreadGoal(result?.goal, threadId);
    if (!saved || (objective != null && saved.objective !== objective.trim())) return null;
    if (!suppressAutoTurn) return saved;
    // The automatic turn can finish or become blocked before interruption.
    // Confirm the same goal after that transition, without retrying the write.
    const current = await this.getThreadGoal(threadId, false).catch(() => null);
    return current?.objective === saved.objective ? current : null;
  }

  async clearThreadGoal(threadId: string, origin?: 'user'): Promise<boolean> {
    const result: any = await this.request('thread/goal/clear', {
      threadId,
      ...(origin ? { origin } : {}),
    }, { timeoutMs: 15_000 });
    return result?.cleared === true;
  }

  async compactThread({
    threadId,
    onTurnStarted = null,
    timeoutMs = 2 * 60 * 1000,
  }: {
    threadId: string;
    onTurnStarted?: ((meta: Record<string, unknown>) => Promise<void> | void) | null;
    timeoutMs?: number;
  }): Promise<ProviderThreadCompactResult> {
    const startedTurnPromise = this.captureNextTurnStartedForThread(
      threadId,
      Math.min(Math.max(2_000, timeoutMs), 10_000),
    );
    const compactedThreadCapture = this.captureThreadCompactedForThread(threadId, timeoutMs);
    try {
      await this.request('thread/compact/start', {
        threadId,
      }, { timeoutMs: 15_000 });
      let turnId = await startedTurnPromise;
      if (turnId) {
        if (typeof onTurnStarted === 'function') {
          await onTurnStarted({
            turnId,
            threadId,
          });
        }
        const turnResult = await this.waitForTurnResult({
          threadId,
          turnId,
          timeoutMs,
        });
        if (turnResult.outputState === 'provider_error' && turnResult.errorMessage) {
          throw new Error(turnResult.errorMessage);
        }
        turnId = turnResult.turnId ?? turnId;
      }
      const compactedThreadId = await Promise.race([
        compactedThreadCapture.promise,
        sleep(turnId ? 750 : Math.min(timeoutMs, 3_000)).then(() => null),
      ]);
      const resolvedThreadId = compactedThreadId || threadId;
      const thread = await this.readThread(resolvedThreadId, false)
        ?? (resolvedThreadId === threadId ? null : await this.readThread(threadId, false));
      return {
        requestedThreadId: threadId,
        threadId: thread?.threadId ?? resolvedThreadId,
        cwd: thread?.cwd ?? null,
        title: thread?.title ?? null,
        turnId,
        status: turnId ? 'completed' : null,
      };
    } finally {
      compactedThreadCapture.cancel();
    }
  }

  async startTurn({
    threadId,
    interactive = false,
    inputText,
    input = null,
    assertInputCurrent,
    cwd = null,
    model = null,
    effort = null,
    serviceTier = null,
    personality = null,
    sandboxMode = null,
    approvalPolicy = null,
    approvalsReviewer = null,
    configOverrides = null,
    collaborationMode = 'default',
    developerInstructions = '',
    onProgress = null,
    onTurnStarted = null,
    onApprovalRequest = null,
    timeoutMs = 15 * 60 * 1000,
  }: {
    threadId: string;
    inputText: string;
    interactive?: boolean;
    input?: CodexTurnInput[] | null;
    assertInputCurrent?: () => void;
    cwd?: string | null;
    model?: string | null;
    effort?: string | null;
    serviceTier?: string | null;
    personality?: string | null;
    sandboxMode?: string | null;
    approvalPolicy?: string | null;
    approvalsReviewer?: ApprovalsReviewer | null;
    configOverrides?: Record<string, unknown> | null;
    collaborationMode?: string;
    developerInstructions?: string;
    onProgress?: ((progress: ProviderTurnProgress) => Promise<void> | void) | null;
    onTurnStarted?: ((meta: Record<string, unknown>) => Promise<void> | void) | null;
    onApprovalRequest?: ((request: ProviderApprovalRequest) => Promise<void> | void) | null;
    timeoutMs?: number;
  }): Promise<ProviderTurnResult> {
    this.logDebug('turn_start_requested', {
      threadId,
      cwd,
      model,
      effort,
      serviceTier,
      personality,
      approvalPolicy,
      sandboxMode,
      collaborationMode,
      timeoutMs,
      inputCount: Array.isArray(input) ? input.length : 1,
      inputSummary: summarizeTurnInput(
        Array.isArray(input) && input.length > 0
          ? input
          : [{
            type: 'text',
            text: inputText,
            text_elements: [],
          }],
      ),
    });
    const sandboxPolicy = typeof sandboxMode === 'string' && sandboxMode.trim()
      ? mapSandboxPolicy(sandboxMode)
      : null;
    const requestPayload: Record<string, unknown> = {
      threadId,
      input: Array.isArray(input) && input.length > 0
        ? input
        : [{
          type: 'text',
          text: inputText,
          text_elements: [],
      }],
      cwd,
      settings: {},
      collaborationMode: serializeCollaborationMode({
        collaborationMode,
        model,
        effort,
        developerInstructions,
      }),
    };
    if (typeof approvalPolicy === 'string' && approvalPolicy.trim()) {
      requestPayload.approvalPolicy = approvalPolicy;
      (requestPayload.settings as Record<string, unknown>).approvalPolicy = approvalPolicy;
    }
    if (sandboxPolicy) {
      requestPayload.sandboxPolicy = sandboxPolicy;
      (requestPayload.settings as Record<string, unknown>).sandboxPolicy = sandboxPolicy;
    }
    // Older bridge callers supplied the reviewer under config, which turn/start ignores.
    if (interactive && !this.isTransportConnected()) await this.start();
    const { approvals_reviewer, ...otherConfig } = configOverrides ?? {};
    const reviewer = approvalsReviewer ?? normalizeApprovalsReviewer(approvals_reviewer);
    if (reviewer) {
      await this.confirmReviewer(threadId, reviewer);
      requestPayload.approvalsReviewer = reviewer;
    }
    if (Object.keys(otherConfig).length > 0) requestPayload.config = otherConfig;
    if (typeof model === 'string' && model.trim()) {
      requestPayload.model = model;
      (requestPayload.settings as Record<string, unknown>).model = model;
    }
    if (typeof serviceTier === 'string' && serviceTier.trim()) {
      requestPayload.serviceTier = serviceTier;
      (requestPayload.settings as Record<string, unknown>).serviceTier = serviceTier;
    }
    if (typeof effort === 'string' && effort.trim()) {
      requestPayload.effort = effort;
      (requestPayload.settings as Record<string, unknown>).reasoningEffort = effort;
    }
    if (typeof personality === 'string' && personality.trim()) {
      requestPayload.personality = personality;
      (requestPayload.settings as Record<string, unknown>).personality = personality;
    }
    if (assertInputCurrent) {
      if (!this.isTransportConnected()) throw new Error('Voice connection expired');
      assertInputCurrent();
    }
    const control = interactive ? new CodexTurnControl(threadId, this) : null;
    // A whole stdio reply can race the turn/start acknowledgement or the
    // asynchronous chat binding. Capture only visible output and terminal events.
    const earlyOutput: any[] = [];
    const capture = (event: any) => {
      if (extractThreadIdFromNotification(event) !== threadId || !extractNotificationTurnId(event.params)) return;
      const { method, params } = event;
      if (method === 'turn/completed' || isErrorNotificationMethod(method) || isAgentDeltaNotificationMethod(method)
        || ((method === 'item/started' || method === 'item/completed') && isAssistantVisibleItem(params.item))) {
        earlyOutput.push(event);
      }
    };
    if (control) {
      this.turnControls.add(control);
      this.on('notification', capture);
    }
    try {
      const result = await this.request('turn/start', requestPayload, { timeoutMs: 30_000 });
      const turn = result?.turn;
      if (!turn?.id) throw new Error('Codex turn/start returned no turn id');
      const turnId = String(turn.id);
      control?.bind(turnId);
      this.logDebug('turn_start_acknowledged', { threadId, turnId, status: String(turn.status ?? '') });
      await onTurnStarted?.({ turnId, threadId, ...(control ? { control } : {}) });
      if (control) this.off('notification', capture);
      return await this.waitForTurnResult({ threadId, turnId, onProgress, onApprovalRequest, timeoutMs, control, earlyOutput });
    } finally {
      if (control) {
        this.off('notification', capture);
        control.close();
        this.turnControls.delete(control);
      }
    }
  }

  async interruptTurn({ threadId, turnId }: { threadId: string; turnId: string }): Promise<void> {
    for (const control of this.turnControls) {
      if (control.threadId === threadId && control.turnId === turnId) control.close();
    }
    await this.request('turn/interrupt', { threadId, turnId }, { timeoutMs: 15_000 });
  }

  getPendingApprovals({
    threadId = null,
    turnId = null,
  }: {
    threadId?: string | null;
    turnId?: string | null;
  } = {}): ProviderApprovalRequest[] {
    return [...this.pendingApprovals.values()]
      .map((entry) => entry.request)
      .filter((entry) => {
        if (threadId && entry.threadId !== threadId) {
          return false;
        }
        if (turnId && entry.turnId !== turnId) {
          return false;
        }
        return true;
      });
  }

  async respondToApproval({
    requestId,
    option,
  }: {
    requestId: string;
    option: 1 | 2 | 3;
  }): Promise<void> {
    const pending = this.pendingApprovals.get(String(requestId)) ?? null;
    if (!pending) {
      throw new Error(`Unknown approval request: ${requestId}`);
    }
    const result = buildApprovalResponseResult(pending, option);
    const approvedExecution = createApprovedExecution(pending, option, this.turnPollNow());
    if (approvedExecution) {
      this.approvedExecutions.set(approvedExecution.requestId, approvedExecution);
    }
    try {
      this.send({
        jsonrpc: '2.0',
        id: pending.rpcResponseId,
        result,
      });
    } catch (error) {
      if (approvedExecution) {
        this.approvedExecutions.delete(approvedExecution.requestId);
      }
      throw error;
    }
    this.pendingApprovals.delete(String(requestId));
    if (approvedExecution) {
      this.logDebug('approval_response_sent', summarizeApprovedExecution(approvedExecution));
    }
  }

  async listModels(): Promise<CodexModelInfo[]> {
    const models = [];
    let cursor = null;
    do {
      const result: any = await this.request('model/list', {
        cursor,
        limit: 100,
        includeHidden: false,
      }, { timeoutMs: 30_000 });
      const rows = Array.isArray(result?.data) ? result.data : [];
      models.push(...rows.map(mapModel));
      cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
    } while (cursor);
    if (this.modelCatalogMode === 'overlay-only' && this.modelCatalog.length > 0) {
      return this.modelCatalog;
    }
    return mergeModelCatalog(models, this.modelCatalog);
  }

  async readUsage(): Promise<ProviderUsageReport | null> {
    const generation = this.threadUsage.generation;
    const [result, identity] = await Promise.all([
      this.request('account/rateLimits/read', {}, { timeoutMs: 15_000 }),
      this.request('account/read', { refreshToken: false }, { timeoutMs: 5000 }).catch(() => null),
    ]);
    if (generation !== this.threadUsage.generation) return null;
    const report = mapAppServerRateLimits(result);
    if (report && identity?.account?.type === 'chatgpt') {
      report.email = normalizeNullableString(identity.account.email);
      report.plan ??= normalizeNullableString(identity.account.planType);
    }
    return report;
  }

  async readThreadUsage(threadId: string) {
    return this.threadUsage.read(threadId, () =>
      this.request('account/usage/read', { threadId }, { timeoutMs: 7500 }));
  }

  async listSkills({
    cwd = null,
    forceReload = false,
  }: {
    cwd?: string | null;
    forceReload?: boolean;
  } = {}): Promise<ProviderSkillsListResult> {
    const result: any = await this.request('skills/list', {
      cwds: cwd ? [cwd] : [],
      forceReload,
    }, { timeoutMs: 30_000 });
    const rows = Array.isArray(result?.data) ? result.data : [];
    const entry = rows.find((item: CodexAppSkillsListEntry) => normalizeNullableString(item?.cwd) === cwd)
      ?? rows[0]
      ?? null;
    return {
      cwd: normalizeNullableString(entry?.cwd) ?? cwd ?? null,
      skills: Array.isArray(entry?.skills) ? entry.skills.map(mapSkillMetadata).filter(Boolean) : [],
      errors: Array.isArray(entry?.errors) ? entry.errors.map(mapSkillErrorInfo).filter(Boolean) : [],
    };
  }

  async setSkillEnabled({
    enabled,
    name = null,
    path = null,
  }: {
    enabled: boolean;
    name?: string | null;
    path?: string | null;
  }): Promise<void> {
    await this.request('skills/config/write', {
      enabled,
      name,
      path,
    }, { timeoutMs: 30_000 });
  }

  async listPlugins({
    cwd = null,
  }: {
    cwd?: string | null;
  } = {}): Promise<ProviderPluginsListResult> {
    const result: CodexAppPluginListResponse = await this.request('plugin/list', {
      cwds: cwd ? [cwd] : [],
    }, { timeoutMs: 30_000 });
    return {
      featuredPluginIds: Array.isArray(result?.featuredPluginIds)
        ? result.featuredPluginIds.map((value) => String(value ?? '').trim()).filter(Boolean)
        : [],
      marketplaceLoadErrors: Array.isArray(result?.marketplaceLoadErrors)
        ? result.marketplaceLoadErrors.map(mapPluginLoadError).filter(Boolean) as ProviderPluginLoadError[]
        : [],
      marketplaces: Array.isArray(result?.marketplaces)
        ? result.marketplaces.map(mapPluginMarketplace).filter(Boolean) as ProviderPluginMarketplace[]
        : [],
    };
  }

  async readPlugin({
    pluginName,
    marketplaceName = null,
    marketplacePath = null,
  }: {
    pluginName: string;
    marketplaceName?: string | null;
    marketplacePath?: string | null;
  }): Promise<ProviderPluginDetail | null> {
    const params: Record<string, unknown> = {
      pluginName,
    };
    if (marketplacePath) {
      params.marketplacePath = marketplacePath;
    } else if (marketplaceName) {
      params.remoteMarketplaceName = marketplaceName;
    }
    const result: any = await this.request('plugin/read', params, { timeoutMs: 30_000 });
    return mapPluginDetail(result?.plugin ?? null, {
      marketplaceName,
      marketplacePath,
    });
  }

  async installPlugin({
    pluginName,
    marketplaceName = null,
    marketplacePath = null,
  }: {
    pluginName: string;
    marketplaceName?: string | null;
    marketplacePath?: string | null;
  }): Promise<ProviderPluginInstallResult> {
    const params: Record<string, unknown> = {
      pluginName,
    };
    if (marketplacePath) {
      params.marketplacePath = marketplacePath;
    } else if (marketplaceName) {
      params.remoteMarketplaceName = marketplaceName;
    }
    const result: CodexAppPluginInstallResponse = await this.request('plugin/install', params, { timeoutMs: 30_000 });
    return {
      authPolicy: normalizeNullableString(result?.authPolicy),
      appsNeedingAuth: Array.isArray(result?.appsNeedingAuth)
        ? result.appsNeedingAuth.map(mapPluginAppSummary).filter(Boolean) as ProviderPluginAppSummary[]
        : [],
    };
  }

  async uninstallPlugin({
    pluginId,
  }: {
    pluginId: string;
  }): Promise<void> {
    await this.request('plugin/uninstall', {
      pluginId,
    }, { timeoutMs: 30_000 });
  }

  async listApps(): Promise<ProviderAppInfo[]> {
    const apps = [];
    let cursor = null;
    do {
      const result: any = await this.request('app/list', {
        cursor,
        limit: 100,
      }, { timeoutMs: 30_000 });
      const rows = Array.isArray(result?.data) ? result.data : [];
      apps.push(...rows.map(mapAppInfo).filter(Boolean));
      cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
    } while (cursor);
    return apps;
  }

  async listMcpServerStatuses(): Promise<ProviderMcpServerStatus[]> {
    const servers = [];
    let cursor = null;
    do {
      const result: any = await this.request('mcpServerStatus/list', {
        cursor,
        limit: 100,
      }, { timeoutMs: 30_000 });
      const rows = Array.isArray(result?.data) ? result.data : [];
      servers.push(...rows.map(mapMcpServerStatus).filter(Boolean));
      cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
    } while (cursor);
    return servers;
  }

  async setAppEnabled({
    appId,
    enabled,
  }: {
    appId: string;
    enabled: boolean;
  }): Promise<void> {
    await this.writeConfigValue({
      keyPath: formatConfigKeyPath(['apps', appId, 'enabled']),
      value: enabled,
    });
  }

  async setMcpServerEnabled({
    name,
    enabled,
  }: {
    name: string;
    enabled: boolean;
  }): Promise<void> {
    await this.writeConfigValue({
      keyPath: formatConfigKeyPath(['mcp_servers', name, 'enabled']),
      value: enabled,
    });
  }

  async startMcpServerOauthLogin({
    name,
    scopes = null,
    timeoutSecs = null,
  }: {
    name: string;
    scopes?: string[] | null;
    timeoutSecs?: number | null;
  }): Promise<ProviderMcpOauthLoginResult> {
    const result: CodexAppMcpOauthLoginResponse = await this.request('mcpServer/oauth/login', {
      name,
      scopes,
      timeoutSecs,
    }, { timeoutMs: 30_000 });
    const authorizationUrl = normalizeNullableString(result?.authorizationUrl);
    if (!authorizationUrl) {
      throw new Error(`mcpServer/oauth/login returned no authorization URL for ${name}`);
    }
    return { authorizationUrl };
  }

  async reloadMcpServers(): Promise<void> {
    await this.request('config/mcpServer/reload', {}, { timeoutMs: 30_000 });
  }

  async writeConfigValue({
    keyPath,
    value,
    mergeStrategy = 'upsert',
    filePath = null,
    expectedVersion = null,
  }: {
    keyPath: string;
    value: unknown;
    mergeStrategy?: 'replace' | 'upsert';
    filePath?: string | null;
    expectedVersion?: string | null;
  }): Promise<void> {
    await this.request('config/value/write', {
      keyPath,
      value,
      mergeStrategy,
      filePath,
      expectedVersion,
    }, { timeoutMs: 30_000 });
  }

  async startServer(): Promise<void> {
    if (this.autolaunch && this.launchCommand?.trim()) {
      const launcher = this.spawnImpl(this.launchCommand, {
        ...this.processOptions,
        shell: true,
        detached: true,
        stdio: 'ignore',
      });
      launcher.unref?.();
    }
    const transportKinds = this.resolveAppServerTransportKinds();
    let lastError: Error | null = null;
    for (let index = 0; index < transportKinds.length; index += 1) {
      const transportKind = transportKinds[index]!;
      try {
        await this.startServerWithTransport(transportKind);
        return;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error ?? 'Unknown Codex app-server start error'));
        const willRetry = index < transportKinds.length - 1;
        this.logDebug('app_server_start_failed', {
          transportKind,
          willRetry,
          error: lastError.message,
        });
        await this.stop();
        if (!willRetry) {
          throw lastError;
        }
      }
    }
    throw lastError ?? new Error('Failed to start Codex app-server');
  }

  resolveAppServerTransportKinds(): Array<'websocket' | 'stdio'> {
    if (this.appServerTransport === 'websocket') {
      return ['websocket'];
    }
    if (this.appServerTransport === 'stdio') {
      return ['stdio'];
    }
    return ['stdio', 'websocket'];
  }

  async startServerWithTransport(transportKind: 'websocket' | 'stdio'): Promise<void> {
    this.childStartError = null;
    this.childStderrTail = [];
    this.stdioLineParts = [];
    this.port = transportKind === 'websocket' ? await reservePort() : null;
    const featureArgs = this.enabledFeatures.flatMap((feature) => ['--enable', feature]);
    const appServerArgs = transportKind === 'websocket'
      ? [...this.codexCliArgs, 'app-server', ...featureArgs, '--listen', `ws://127.0.0.1:${this.port}`]
      : [...this.codexCliArgs, 'app-server', ...featureArgs, '--listen', 'stdio://'];
    const launchSpec = createCodexAppServerLaunchSpec({
      command: this.codexCliBin,
      args: appServerArgs,
      platform: this.platform,
    });
    try {
      this.child = launchSpec.args
        ? this.spawnImpl(launchSpec.command, launchSpec.args, {
          stdio: transportKind === 'stdio' ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
          ...launchSpec.options,
          ...this.processOptions,
        })
        : this.spawnImpl(launchSpec.command, {
          stdio: transportKind === 'stdio' ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
          ...launchSpec.options,
          ...this.processOptions,
        });
    } catch (error) {
      throw createCodexLaunchError({
        command: launchSpec.displayCommand,
        error,
        platform: this.platform,
      });
    }
    this.logDebug('app_server_spawned', {
      command: launchSpec.displayCommand,
      spawnCommand: launchSpec.command,
      spawnArgs: launchSpec.args,
      transportKind,
      port: this.port,
      codexCliArgs: this.codexCliArgs,
      enabledFeatures: this.enabledFeatures,
      autolaunch: this.autolaunch,
      launchCommand: this.launchCommand,
    });
    const child = this.child;
    if (transportKind === 'stdio') {
      child.stdout?.on('data', (chunk) => {
        if (this.child === child) this.handleStdioData(chunk);
      });
    }
    this.child.stderr?.on('data', (chunk) => {
      const text = String(chunk).trim();
      if (text) {
        rememberCodexStderrLine(this.childStderrTail, text);
        this.logger.debug?.(`[codex-app] codex.stderr ${text}`);
      }
    });
    this.child.on('error', (error) => {
      this.childStartError = createCodexLaunchError({
        command: launchSpec.displayCommand,
        error,
        platform: this.platform,
      });
    });
    child.on('exit', () => {
      if (this.child !== child) return;
      this.invalidateConnection();
      this.connected = false;
      this.socket = null;
      this.transportKind = null;
    });
    if (transportKind === 'stdio') {
      this.transportKind = 'stdio';
      this.connected = true;
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (this.childStartError) {
        throw this.childStartError;
      }
      if (this.child && this.child.exitCode !== null) {
        throw createCodexAppServerExitedError({
          command: this.codexCliBin,
          exitCode: this.child.exitCode,
          stderrTail: this.childStderrTail,
          transportKind,
        });
      }
    } else {
      await this.connectWebSocket();
    }
    await this.initialize();
  }

  handleStdioData(chunk: unknown): void {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk ?? ''));
    let start = 0;
    for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
      const part = bytes.subarray(start, end);
      let line: string;
      if (this.stdioLineParts.length) {
        this.stdioLineParts.push(part);
        line = Buffer.concat(this.stdioLineParts).toString('utf8').trim();
        this.stdioLineParts = [];
      } else {
        line = part.toString('utf8').trim();
      }
      if (line) this.handleMessage(line);
      start = end + 1;
    }
    if (start < bytes.length) this.stdioLineParts.push(bytes.subarray(start));
  }

  async connectWebSocket(): Promise<void> {
    const url = `ws://127.0.0.1:${this.port}`;
    const started = Date.now();
    while (Date.now() - started < APP_SERVER_CONNECT_TIMEOUT_MS) {
      if (this.childStartError) {
        throw this.childStartError;
      }
      if (this.child && this.child.exitCode !== null && !this.connected) {
        throw createCodexAppServerExitedError({
          command: this.codexCliBin,
          exitCode: this.child.exitCode,
          stderrTail: this.childStderrTail,
        });
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const ws = this.webSocketFactory(url);
          const onError = (error: any) => {
            ws.close();
            reject(error instanceof Error ? error : new Error(String(error?.message ?? 'WebSocket connect failed')));
          };
          ws.addEventListener('open', () => {
            this.socket = ws;
            this.transportKind = 'websocket';
            this.connected = true;
            ws.addEventListener('message', (message) => {
              if (this.socket === ws) this.handleMessage(String(message.data));
            });
            ws.addEventListener('close', () => {
              if (this.socket !== ws) return;
              this.invalidateConnection();
              this.connected = false;
              this.socket = null;
            });
            resolve();
          }, { once: true });
          ws.addEventListener('error', onError, { once: true });
        });
        return;
      } catch {
        await sleep(250);
      }
    }
    if (this.childStartError) {
      throw this.childStartError;
    }
    throw createCodexConnectTimeoutError({
      command: this.codexCliBin,
      url,
      stderrTail: this.childStderrTail,
    });
  }

  async initialize(): Promise<void> {
    this.invalidateConnection();
    const handshake = await this.request('initialize', {
      clientInfo: this.clientInfo,
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: [
          'codex/event/agent_reasoning_delta',
          'codex/event/reasoning_content_delta',
          'codex/event/reasoning_raw_content_delta',
          'codex/event/exec_command_output_delta',
        ],
      },
    }, { timeoutMs: 30_000 });
    this.runningVersion = typeof handshake?.userAgent === 'string'
      ? handshake.userAgent.match(/^[^\s/]+\/(\d+\.\d+\.\d+[\w.+-]*)/u)?.[1] ?? null
      : null;
    this.send({ jsonrpc: '2.0', method: 'initialized' });
  }

  async request(method: string, params: any, { timeoutMs = 30_000 }: { timeoutMs?: number } = {}): Promise<any> {
    if (!this.isTransportConnected()) {
      await this.start();
    }
    const id = String(++this.requestId);
    const startedAt = this.turnPollNow();
    this.logDebug('rpc_request_start', {
      id,
      method,
      timeoutMs,
      params: summarizeRpcParams(method, params),
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) {
          return;
        }
        this.pending.delete(id);
        this.logDebug('rpc_request_timeout', {
          id,
          method,
          elapsedMs: this.turnPollNow() - startedAt,
        });
        reject(new Error(`Timed out waiting for Codex JSON-RPC response to ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          this.logDebug('rpc_request_result', {
            id,
            method,
            elapsedMs: this.turnPollNow() - startedAt,
            result: summarizeRpcResult(method, result),
          });
          resolve(result);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.logDebug('rpc_request_error', {
            id,
            method,
            elapsedMs: this.turnPollNow() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          });
          reject(error);
        },
      });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  send(payload: any): void {
    if (this.transportKind === 'stdio') {
      if (!this.child?.stdin?.writable) {
        throw new Error('Codex app-server stdio is not open');
      }
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return;
    }
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Codex app-server socket is not open');
    }
    this.socket.send(JSON.stringify(payload));
  }

  handleMessage(raw: string): void {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if ('id' in message && !('method' in message)) {
      const pending = this.pending.get(String(message.id));
      if (!pending) {
        return;
      }
      this.pending.delete(String(message.id));
      if (message.error) {
        pending.reject(Object.assign(new Error(message.error.message || 'JSON-RPC error'), { code: 'CODEX_RPC_REJECTED' }));
        return;
      }
      pending.resolve(message.result);
      return;
    }

    if ('method' in message) {
      this.threadUsage.observe(message.method, message.params);
      const threadId = message.params?.threadId;
      const turnId = extractNotificationTurnId(message.params);
      if (threadId && ['turn/started', 'thread/settings/updated', 'thread/closed', 'thread/archived'].includes(message.method)) {
        this.freshPermissions.delete(threadId);
      }
      if (threadId && (message.method === 'thread/closed' || message.method === 'thread/archived')) {
        this.discardApprovals(threadId);
      } else if (threadId && turnId && message.method === 'turn/completed') {
        this.discardApprovals(threadId, turnId);
      }
      let handled = false;
      for (const control of this.turnControls) {
        if (control.handle(message)) handled = true;
      }
      if (handled) return;
      if (message.method === 'thread/settings/updated' && this.threadReviewers.has(threadId)) {
        this.recordReviewer(threadId, message.params.threadSettings?.approvalsReviewer);
      } else if (message.method === 'thread/closed' || message.method === 'thread/archived') {
        this.threadReviewers.delete(threadId);
      } else if (message.method === 'serverRequest/resolved') {
        const id = message.params?.requestId;
        const pending = this.pendingApprovals.get(String(id));
        if (pending && pending.rpcResponseId === id && pending.request.threadId === threadId) {
          this.pendingApprovals.delete(pending.rpcId);
          for (const control of this.turnControls) control.approvalResolved(pending.request);
        }
      }
      this.noteApprovedExecutionSignalFromNotification(message);
      this.logDebug('rpc_notification', summarizeNotificationMessage(message));
      if ('id' in message && this.handleServerRequest(message)) {
        return;
      }
      this.emit('notification', message);
    }
  }

  handleServerRequest(message: any): boolean {
    const pendingApproval = mapPendingApproval(message);
    if (!pendingApproval) {
      this.emit('server_request', message);
      return false;
    }
    this.pendingApprovals.set(pendingApproval.rpcId, pendingApproval);
    this.emit('approval_request', pendingApproval.request);
    return true;
  }

  rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  captureNextTurnStartedForThread(threadId: string, timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (turnId: string | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.off('notification', onNotification);
        resolve(turnId);
      };
      const onNotification = (message: any) => {
        if (String(message?.method ?? '') !== 'turn/started') {
          return;
        }
        if (extractThreadIdFromNotification(message) !== threadId) {
          return;
        }
        finish(extractNotificationTurnId(message?.params ?? null));
      };
      const timer = setTimeout(() => finish(null), Math.max(100, timeoutMs));
      this.on('notification', onNotification);
    });
  }

  captureThreadCompactedForThread(threadId: string, timeoutMs: number): {
    promise: Promise<string | null>;
    cancel: () => void;
  } {
    let finishRef: ((nextThreadId: string | null) => void) | null = null;
    const promise = new Promise<string | null>((resolve) => {
      let settled = false;
      const finish = (nextThreadId: string | null) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.off('notification', onNotification);
        resolve(nextThreadId);
      };
      finishRef = finish;
      const onNotification = (message: any) => {
        if (String(message?.method ?? '') !== 'thread/compacted') {
          return;
        }
        const compacted = extractCompactedThreadIds(message);
        if (!compacted.sourceThreadId || compacted.sourceThreadId !== threadId) {
          return;
        }
        finish(compacted.nextThreadId ?? compacted.sourceThreadId);
      };
      const timer = setTimeout(() => finish(null), Math.max(100, timeoutMs));
      this.on('notification', onNotification);
    });
    return {
      promise,
      cancel: () => {
        finishRef?.(null);
      },
    };
  }

  getApprovedExecutions({
    threadId = null,
    turnId = null,
    activeOnly = false,
  }: {
    threadId?: string | null;
    turnId?: string | null;
    activeOnly?: boolean;
  } = {}): ApprovedExecution[] {
    return [...this.approvedExecutions.values()].filter((entry) => {
      if (threadId && entry.threadId !== threadId) {
        return false;
      }
      if (turnId && entry.turnId && entry.turnId !== turnId) {
        return false;
      }
      if (activeOnly && entry.completedAt) {
        return false;
      }
      return true;
    });
  }

  noteApprovedExecutionSignalFromNotification(message: any): void {
    const signalKind = classifyApprovedExecutionSignal(message?.method);
    if (!signalKind) {
      return;
    }
    const threadId = extractThreadIdFromNotification(message);
    if (!threadId) {
      return;
    }
    this.noteApprovedExecutionSignal({
      threadId,
      turnId: extractNotificationTurnId(message?.params ?? null),
      itemId: extractItemId(message?.params ?? null),
      signalKind,
      markCompleted: signalKind === 'item_completed' || signalKind === 'turn_completed',
    });
  }

  noteApprovedExecutionSignal({
    threadId,
    turnId = null,
    itemId = null,
    signalKind,
    markCompleted = false,
  }: {
    threadId: string;
    turnId?: string | null;
    itemId?: string | null;
    signalKind: string;
    markCompleted?: boolean;
  }): void {
    const now = this.turnPollNow();
    for (const entry of this.approvedExecutions.values()) {
      if (entry.completedAt) {
        continue;
      }
      if (entry.threadId !== threadId) {
        continue;
      }
      if (turnId && entry.turnId && entry.turnId !== turnId) {
        continue;
      }
      if (!turnId && entry.turnId && !isThreadLevelApprovedExecutionSignal(signalKind)) {
        continue;
      }
      const firstSignal = entry.signalCount === 0;
      entry.lastSignalAt = now;
      entry.lastSignalKind = signalKind;
      entry.signalCount += 1;
      if (
        markCompleted
        && (
          !itemId
          || !entry.itemId
          || entry.itemId === itemId
        )
      ) {
        entry.completedAt = now;
      }
      if (firstSignal || entry.completedAt) {
        this.logDebug('approval_signal', summarizeApprovedExecutionSignal(entry, signalKind));
      }
    }
  }

  observeApprovedExecutionTurnSnapshot({
    threadId,
    turnId,
    turn,
  }: {
    threadId: string;
    turnId: string;
    turn: any;
  }): void {
    const activeEntries = this.getApprovedExecutions({ threadId, turnId, activeOnly: true });
    if (activeEntries.length === 0 || !turn) {
      return;
    }
    const snapshotKey = buildTurnSnapshotKey(turn);
    let changed = false;
    for (const entry of activeEntries) {
      if (!entry.lastObservedTurnSnapshotKey) {
        entry.lastObservedTurnSnapshotKey = snapshotKey;
        continue;
      }
      if (entry.lastObservedTurnSnapshotKey !== snapshotKey) {
        entry.lastObservedTurnSnapshotKey = snapshotKey;
        changed = true;
      }
    }
    if (changed) {
      this.noteApprovedExecutionSignal({
        threadId,
        turnId,
        signalKind: 'turn_snapshot_changed',
      });
    }
  }

  inspectApprovedExecutionStall({
    threadId,
    turnId,
    timeoutMs,
  }: {
    threadId: string;
    turnId: string;
    timeoutMs: number;
  }): null | {
    entry: ApprovedExecution;
    idleMs: number;
    idleLimitMs: number;
  } {
    const activeEntries = this.getApprovedExecutions({ threadId, turnId, activeOnly: true });
    if (activeEntries.length === 0) {
      return null;
    }
    const now = this.turnPollNow();
    const idleLimitMs = computeApprovedExecutionIdleLimitMs(timeoutMs);
    let stalledEntry: ApprovedExecution | null = null;
    let stalledIdleMs = 0;
    for (const entry of activeEntries) {
      const idleMs = Math.max(0, now - Math.max(entry.lastSignalAt, entry.approvedAt));
      if (idleMs < idleLimitMs) {
        continue;
      }
      if (!stalledEntry || idleMs > stalledIdleMs) {
        stalledEntry = entry;
        stalledIdleMs = idleMs;
      }
    }
    if (!stalledEntry) {
      return null;
    }
    return {
      entry: stalledEntry,
      idleMs: stalledIdleMs,
      idleLimitMs,
    };
  }

  clearApprovedExecutionsForTurn({
    threadId,
    turnId,
  }: {
    threadId: string;
    turnId: string;
  }): void {
    for (const [requestId, entry] of this.approvedExecutions.entries()) {
      if (entry.threadId !== threadId) {
        continue;
      }
      if (entry.turnId && entry.turnId !== turnId) {
        continue;
      }
      this.approvedExecutions.delete(requestId);
    }
  }

  async waitForTurnResult({
    threadId,
    turnId,
    onProgress,
    onApprovalRequest,
    timeoutMs,
    control,
    earlyOutput = [],
  }: {
    earlyOutput?: any[];
    control?: CodexTurnControl | null;
    threadId: string;
    turnId: string;
    onProgress?: ((progress: ProviderTurnProgress) => Promise<void> | void) | null;
    onApprovalRequest?: ((request: ProviderApprovalRequest) => Promise<void> | void) | null;
    timeoutMs: number;
  }): Promise<ProviderTurnResult> {
    let deadline = this.turnPollNow() + timeoutMs;
    let waitingSince: number | null = null;
    let firstTerminalWithoutOutputAt = null;
    let lastTurnSnapshotKey = null;
    let stableTerminalReadCount = 0;
    let emptyInterruptReads = 0;
    let pollCount = 0;
    let includeTurnsUnsupported = this.transportKind === 'stdio';
    let includeTurnsUnsupportedAt = includeTurnsUnsupported ? this.turnPollNow() : 0;
    let threadSummaryForFallback: ProviderThreadSummary | null = null;
    let pendingApprovalWaitLogged = false;
    let lastPendingApprovalCount = 0;
    const terminalSettleMs = computeTerminalSettleMs(timeoutMs);
    const progressState: ProgressState = {
      commentaryText: '',
      finalAnswerText: '',
      sawAssistantActivity: false,
      lastAssistantActivityAt: 0,
    };
    const itemOutputKinds = new Map();
    let sawTerminalNotification = false;
    let completedTurn: ReturnType<typeof mapTurn> | null = null;
    let interrupted = false;
    let terminalRuntimeError: string | null = null;
    const onNotification = (notification) => {
      const source = extractThreadIdFromNotification(notification);
      if (source && source !== threadId) return;
      if (isTerminalNotificationForThread(notification, threadId, turnId)) {
        sawTerminalNotification = true;
        const turn = notification.params?.turn;
        const status = normalizeTurnStatusKey(turn?.status);
        if (status === 'completed' && turn.id === turnId) completedTurn = mapTurn(turn);
        if (['interrupted', 'cancelled', 'canceled', 'aborted'].includes(status)) interrupted = true;
        if (status === 'failed') terminalRuntimeError = extractTextCandidate(turn?.error) || 'Codex turn failed';
      }
      if (isErrorNotificationForThreadTurn(notification, threadId, turnId)) {
        const notificationErrorMessage = extractNotificationErrorMessage(notification);
        if (!notificationErrorMessage) {
          this.logDebug('turn_wait_unclassified_error_notification', {
            threadId,
            turnId,
            method: notification?.method ?? null,
          });
          return;
        }
        if (isTransientNotificationErrorMessage(notificationErrorMessage)) {
          this.logDebug('turn_wait_transient_error_notification', {
            threadId,
            turnId,
            errorMessage: notificationErrorMessage,
          });
          return;
        }
        terminalRuntimeError = notificationErrorMessage;
        sawTerminalNotification = true;
        return;
      }
      const progress = extractProgressUpdate(notification, turnId, itemOutputKinds, progressState);
      if (!progress) {
        return;
      }
      if (progress.outputKind === 'final_answer') {
        progressState.finalAnswerText += progress.delta;
      } else {
        progressState.commentaryText += progress.delta;
      }
      progressState.sawAssistantActivity = true;
      progressState.lastAssistantActivityAt = this.turnPollNow();
      if (typeof onProgress === 'function') {
        void onProgress({
          text: progress.outputKind === 'final_answer'
            ? progressState.finalAnswerText
            : progressState.commentaryText,
          delta: progress.delta,
          outputKind: progress.outputKind,
        });
      }
    };
    const onApprovalEvent = (request: ProviderApprovalRequest) => {
      if (request.threadId !== threadId) {
        return;
      }
      if (request.turnId && request.turnId !== turnId) {
        return;
      }
      if (typeof onApprovalRequest === 'function') {
        void onApprovalRequest(request);
      }
    };
    const interruption = (): ProviderTurnResult => ({
      turnId, threadId, title: threadSummaryForFallback?.title ?? null, outputText: '',
      outputArtifacts: [], outputMedia: [], outputState: 'interrupted',
      previewText: progressState.finalAnswerText,
      finalSource: progressState.finalAnswerText ? 'progress_only' : 'none',
      status: 'interrupted',
    });
    this.on('notification', onNotification);
    this.on('approval_request', onApprovalEvent);
    this.logDebug('turn_wait_start', {
      threadId,
      turnId,
      timeoutMs,
      deadline,
      terminalSettleMs,
    });
    try {
      for (const event of earlyOutput.splice(0)) {
        if (extractNotificationTurnId(event.params) === turnId) onNotification(event);
      }
      // A fast server can ask before turn/start resolves or while the bridge
      // binds the turn to a chat. Never replay a request without an exact turn.
      for (const request of this.getPendingApprovals({ threadId, turnId })) {
        if (request.turnId === turnId) onApprovalEvent(request);
      }
      while (true) {
        // stdio relies on notifications. A cancelled approval can finish with no assistant text.
        if (interrupted) return interruption();
        if (control?.disconnected && !sawTerminalNotification) {
          terminalRuntimeError = 'The local Codex connection closed. Check the thread before starting another turn.';
        }
        const pendingApprovalCount = this.getPendingApprovals({ threadId, turnId }).length;
        const now = this.turnPollNow();
        if (waitingSince !== null) deadline += Math.max(0, now - waitingSince);
        waitingSince = control?.questions().some(set => set.blocking) ? now : null;
        const pastDeadline = waitingSince === null && now >= deadline;
        if (pastDeadline && pendingApprovalCount === 0 && !terminalRuntimeError) {
          break;
        }
        if (pastDeadline && pendingApprovalCount > 0) {
          if (!pendingApprovalWaitLogged || pendingApprovalCount !== lastPendingApprovalCount) {
            this.logDebug('turn_wait_continue', {
              threadId,
              turnId,
              pollCount,
              reason: 'pending_approval_wait',
              pendingApprovalCount,
            });
          }
          pendingApprovalWaitLogged = true;
          lastPendingApprovalCount = pendingApprovalCount;
        } else {
          pendingApprovalWaitLogged = false;
          lastPendingApprovalCount = pendingApprovalCount;
        }
        if (terminalRuntimeError) {
          const result = {
            turnId,
            threadId,
            title: threadSummaryForFallback?.title ?? null,
            outputText: '',
            outputArtifacts: [],
            outputMedia: [],
            outputState: 'provider_error',
            previewText: progressState.finalAnswerText,
            finalSource: 'notification_error',
            status: null,
            errorMessage: terminalRuntimeError,
          };
          this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
          return result;
        }
        pollCount += 1;
        let thread = threadSummaryForFallback;
        if (!includeTurnsUnsupported) {
          try {
            thread = await this.readThread(threadId, true);
            threadSummaryForFallback = thread;
          } catch (error) {
            if (control?.disconnected && !sawTerminalNotification) continue;
            if (isThreadMaterializationPendingError(error)) {
              this.logDebug('turn_poll_retry', {
                threadId,
                turnId,
                pollCount,
                reason: 'thread_materialization_pending',
              });
              await this.turnPollSleep(1000);
              continue;
            }
            if (isRequestTimeoutError(error)) {
              this.logDebug('turn_poll_retry', {
                threadId,
                turnId,
                pollCount,
                reason: 'thread_read_timeout',
              });
              await this.turnPollSleep(1000);
              continue;
            }
            if (isIncludeTurnsUnsupportedError(error)) {
              includeTurnsUnsupported = true;
              includeTurnsUnsupportedAt ||= this.turnPollNow();
              try {
                thread = await this.readThread(threadId, false);
                threadSummaryForFallback = thread;
              } catch {
                thread = threadSummaryForFallback;
              }
              this.logDebug('turn_poll_retry', {
                threadId,
                turnId,
                pollCount,
                reason: 'thread_read_include_turns_unsupported',
              });
            } else {
              throw error;
            }
          }
        }
        let turn = includeTurnsUnsupported
          ? null
          : thread?.turns?.find((entry) => entry.id === turnId) ?? null;
        this.logDebug('turn_poll_snapshot', {
          threadId,
          turnId,
          pollCount,
          elapsedMs: timeoutMs - Math.max(0, deadline - this.turnPollNow()),
          threadFound: Boolean(thread),
          threadPath: thread?.path ?? null,
          turn: summarizeTurnSnapshot(turn),
          progress: summarizeProgressState(progressState),
        });
        if (interrupted) return interruption();
        if (terminalRuntimeError) {
          const result = {
            turnId,
            threadId,
            title: thread?.title ?? null,
            outputText: '',
            outputArtifacts: [],
            outputMedia: [],
            outputState: 'provider_error',
            previewText: progressState.finalAnswerText,
            finalSource: 'notification_error',
            status: turn?.status ?? null,
            errorMessage: terminalRuntimeError,
          };
          this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
          return result;
        }
        if (includeTurnsUnsupported) {
          const previewText = progressState.finalAnswerText || progressState.commentaryText;
          const settleAnchor = Math.max(
            includeTurnsUnsupportedAt,
            progressState.lastAssistantActivityAt || 0,
          );
          const settleElapsedMs = settleAnchor ? this.turnPollNow() - settleAnchor : 0;
          if (
            (
              !sawTerminalNotification
              || !previewText
              || settleElapsedMs < 500
            )
            && (waitingSince !== null || this.turnPollNow() + 250 < deadline)
          ) {
            await this.turnPollSleep(250);
            continue;
          }
          if (previewText) {
            const result = {
              turnId,
              threadId,
              title: thread?.title ?? null,
              outputText: previewText,
              outputArtifacts: [],
              outputMedia: [],
              outputState: sawTerminalNotification ? 'complete' : 'partial',
              previewText: progressState.finalAnswerText,
              finalSource: progressState.finalAnswerText ? 'progress_only' : 'commentary_only',
              status: sawTerminalNotification ? 'completed' : null,
            };
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          if (sawTerminalNotification) {
            const result = {
              turnId,
              threadId,
              title: thread?.title ?? null,
              outputText: '',
              outputArtifacts: [],
              outputMedia: [],
              outputState: 'missing',
              previewText: '',
              finalSource: 'none',
              status: 'completed',
            };
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          await this.turnPollSleep(250);
          continue;
        }
        // A just-acknowledged turn can appear as an empty interrupted row in
        // the rollout before its first input is on disk. Read the same turn
        // again without replaying it. An actual turn/completed interruption
        // takes precedence above, including during a blocking question.
        if (normalizeTurnStatusKey(turn?.status) === 'interrupted' && !turn.error && !turn.items.length) {
          const pendingDecision = pendingApprovalCount > 0 || control?.questions().some(set => set.blocking);
          if (completedTurn) {
            turn = completedTurn;
          } else if (pendingDecision || (++emptyInterruptReads <= 2 && this.turnPollNow() + 250 < deadline)) {
            await this.turnPollSleep(250);
            continue;
          }
        } else {
          emptyInterruptReads = 0;
        }
        if (turn) {
          this.observeApprovedExecutionTurnSnapshot({
            threadId,
            turnId,
            turn,
          });
        }
        const approvedExecutionStall = this.inspectApprovedExecutionStall({
          threadId,
          turnId,
          timeoutMs,
        });
        if (approvedExecutionStall) {
          this.logDebug('turn_wait_error', {
            threadId,
            turnId,
            pollCount,
            reason: 'approved_execution_stalled',
            idleMs: approvedExecutionStall.idleMs,
            idleLimitMs: approvedExecutionStall.idleLimitMs,
            approval: summarizeApprovedExecution(approvedExecutionStall.entry),
          });
          throw new Error(buildApprovedExecutionStallError(approvedExecutionStall));
        }
        if (turn && isTurnTerminal(turn.status)) {
          const outputText = extractTurnOutputText(turn);
          if (outputText) {
            this.noteApprovedExecutionSignal({
              threadId,
              turnId,
              signalKind: 'turn_terminal',
              markCompleted: true,
            });
            const outputArtifacts = extractTurnOutputArtifacts(turn);
            const result = {
              turnId,
              threadId,
              title: thread?.title ?? null,
              outputText,
              outputArtifacts,
              outputMedia: normalizeLegacyImageMedia(outputArtifacts),
              outputState: 'complete',
              previewText: progressState.finalAnswerText,
              finalSource: 'thread_items',
              status: turn.status,
            };
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          const outputArtifacts = extractTurnOutputArtifacts(turn);
          if (outputArtifacts.length > 0) {
            this.noteApprovedExecutionSignal({
              threadId,
              turnId,
              signalKind: 'turn_terminal',
              markCompleted: true,
            });
            const result = {
              turnId,
              threadId,
              title: thread?.title ?? null,
              outputText: '',
              outputArtifacts,
              outputMedia: normalizeLegacyImageMedia(outputArtifacts),
              outputState: 'complete',
              previewText: progressState.finalAnswerText,
              finalSource: 'thread_items_media',
              status: turn.status,
            };
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          const sessionState = inspectTurnCompletionFromSessionPath(thread?.path ?? null, turnId);
          const hasAssistantVisibleItems = turn.items.some((item) => isAssistantVisibleItem(item));
          const completionState = classifyTurnCompletionState(turn);
          this.logDebug('turn_terminal_state', {
            threadId,
            turnId,
            pollCount,
            turn: summarizeTurnSnapshot(turn),
            hasAssistantVisibleItems,
            completionState,
            sessionState: summarizeSessionState(thread?.path ?? null, sessionState),
            progress: summarizeProgressState(progressState),
          });
          if (completionState === 'interrupted') {
            this.noteApprovedExecutionSignal({
              threadId,
              turnId,
              signalKind: 'turn_terminal',
              markCompleted: true,
            });
            const result = {
              turnId,
              threadId,
              title: thread?.title ?? null,
              outputText: '',
              outputState: 'interrupted',
              previewText: progressState.finalAnswerText,
              finalSource: progressState.finalAnswerText ? 'progress_only' : 'none',
              status: turn.status,
            };
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          if (turn.error) {
            this.logDebug('turn_wait_error', {
              threadId,
              turnId,
              pollCount,
              error: turn.error,
            });
            throw new Error(turn.error);
          }
          if (sessionState.lastAgentMessage && hasAssistantVisibleItems) {
            this.noteApprovedExecutionSignal({
              threadId,
              turnId,
              signalKind: 'session_task_complete',
              markCompleted: true,
            });
            const result = buildSessionTaskCompleteResult({
              turnId,
              threadId,
              title: thread?.title ?? null,
              status: turn.status,
              previewText: progressState.finalAnswerText,
              sessionState,
            });
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          const sessionTaskCompleteNeedsMaterializationWait = shouldWaitForSessionTaskMaterialization(
            sessionState,
            hasAssistantVisibleItems,
          );
          if (shouldWaitForSettledOutputAfterTerminalTurn(turn, progressState) || sessionTaskCompleteNeedsMaterializationWait) {
            const snapshotKey = buildTurnSnapshotKey(turn);
            if (snapshotKey === lastTurnSnapshotKey) {
              stableTerminalReadCount += 1;
            } else {
              lastTurnSnapshotKey = snapshotKey;
              stableTerminalReadCount = 1;
            }
            firstTerminalWithoutOutputAt ??= this.turnPollNow();
            if (
              (
                this.turnPollNow() - firstTerminalWithoutOutputAt < terminalSettleMs
                || stableTerminalReadCount < 3
              )
              && this.turnPollNow() + 1000 < deadline
            ) {
              this.logDebug('turn_wait_continue', {
                threadId,
                turnId,
                pollCount,
                reason: sessionTaskCompleteNeedsMaterializationWait
                  ? 'session_task_materialization_wait'
                  : 'terminal_settle_wait',
                stableTerminalReadCount,
                terminalElapsedMs: this.turnPollNow() - firstTerminalWithoutOutputAt,
                terminalSettleMs,
              });
              await this.turnPollSleep(1000);
              continue;
            }
          }
          if (sessionState.lastAgentMessage || sessionState.outputArtifacts.length > 0) {
            this.noteApprovedExecutionSignal({
              threadId,
              turnId,
              signalKind: 'session_task_complete',
              markCompleted: true,
            });
            const result = buildSessionTaskCompleteResult({
              turnId,
              threadId,
              title: thread?.title ?? null,
              status: turn.status,
              previewText: progressState.finalAnswerText,
              sessionState,
            });
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          if (sessionState.hasTaskComplete) {
            this.noteApprovedExecutionSignal({
              threadId,
              turnId,
              signalKind: 'session_task_complete',
              markCompleted: true,
            });
            const previewText = resolveTurnPreviewText(turn, progressState);
            if (!previewText && sessionState.runtimeError) {
              const result = {
                turnId,
                threadId,
                title: thread?.title ?? null,
                outputText: '',
                outputState: 'provider_error',
                previewText: '',
                finalSource: 'session_runtime_error',
                status: turn.status,
                errorMessage: sessionState.runtimeError,
              };
              this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
              return result;
            }
            const result = {
              turnId,
              threadId,
              title: thread?.title ?? null,
              outputText: '',
              outputState: previewText ? 'partial' : 'missing',
              previewText,
              finalSource: progressState.finalAnswerText
                ? 'progress_only'
                : progressState.commentaryText
                  ? 'commentary_only'
                  : 'session_task_complete_empty',
              status: turn.status,
            };
            this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
            return result;
          }
          if (shouldWaitForTaskCompleteBeforeMissing(thread?.path ?? null, sessionState)) {
            if (this.turnPollNow() + 1000 < deadline) {
              this.logDebug('turn_wait_continue', {
                threadId,
                turnId,
                pollCount,
                reason: 'waiting_for_session_task_complete',
                sessionPath: thread?.path ?? null,
              });
              await this.turnPollSleep(1000);
              continue;
            }
            const previewText = resolveTurnPreviewText(turn, progressState);
            if (previewText) {
              const result = {
                turnId,
                threadId,
                title: thread?.title ?? null,
                outputText: '',
                outputState: 'partial',
                previewText,
                finalSource: progressState.finalAnswerText ? 'progress_only' : 'commentary_only',
                status: turn.status,
              };
              this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
              return result;
            }
            this.logDebug('turn_wait_error', {
              threadId,
              turnId,
              pollCount,
              reason: 'task_complete_timeout_without_preview',
            });
            throw new Error(`Timed out waiting for Codex turn ${turnId}`);
          }
          if (hasUnsettledAssistantActivity(turn, progressState)) {
            if (this.turnPollNow() + 1000 < deadline) {
              this.logDebug('turn_wait_continue', {
                threadId,
                turnId,
                pollCount,
                reason: 'unsettled_assistant_activity',
                progress: summarizeProgressState(progressState),
              });
              await this.turnPollSleep(1000);
              continue;
            }
            const previewText = resolveTurnPreviewText(turn, progressState);
            if (previewText) {
              const result = {
                turnId,
                threadId,
                title: thread?.title ?? null,
                outputText: '',
                outputState: 'partial',
                previewText,
                finalSource: progressState.finalAnswerText ? 'progress_only' : 'commentary_only',
                status: turn.status,
              };
              this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
              return result;
            }
            this.logDebug('turn_wait_error', {
              threadId,
              turnId,
              pollCount,
              reason: 'assistant_activity_timeout_without_preview',
            });
            throw new Error(`Timed out waiting for Codex turn ${turnId}`);
          }
          const previewText = resolveTurnPreviewText(turn, progressState);
          const result = {
            turnId,
            threadId,
            title: thread?.title ?? null,
            outputText: '',
            outputState: previewText ? 'partial' : 'missing',
            previewText,
            finalSource: progressState.finalAnswerText
              ? 'progress_only'
              : progressState.commentaryText
                ? 'commentary_only'
                : 'none',
            status: turn.status,
          };
          this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
          return result;
        }
        await this.turnPollSleep(1000);
      }
      const previewText = progressState.finalAnswerText || progressState.commentaryText;
      if (previewText) {
        const result = {
          turnId,
          threadId,
          title: null,
          outputText: '',
          outputState: 'partial',
          previewText,
          finalSource: progressState.finalAnswerText ? 'progress_only' : 'commentary_only',
          status: null,
        };
        this.logDebug('turn_wait_return', summarizeTurnResultForDebug(result));
        return result;
      }
      this.logDebug('turn_wait_error', {
        threadId,
        turnId,
        pollCount,
        reason: 'overall_timeout_without_preview',
      });
      throw new Error(`Timed out waiting for Codex turn ${turnId}`);
    } finally {
      this.clearApprovedExecutionsForTurn({ threadId, turnId });
      this.off('notification', onNotification);
      this.off('approval_request', onApprovalEvent);
    }
  }
}

function mapPendingApproval(message: any): PendingApproval | null {
  const rpcId = String(message?.id ?? '').trim();
  const method = String(message?.method ?? '').trim();
  if (!rpcId || !method) {
    return null;
  }
  const rpcResponseId = typeof message?.id === 'number' ? message.id : rpcId;
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return {
        rpcId,
        rpcResponseId,
        transportKind: 'v2_command',
        request: mapCommandExecutionApprovalRequest(rpcId, message.params),
      };
    case 'item/fileChange/requestApproval':
      return {
        rpcId,
        rpcResponseId,
        transportKind: 'v2_file_change',
        request: mapFileChangeApprovalRequest(rpcId, message.params),
      };
    case 'item/permissions/requestApproval':
      return {
        rpcId,
        rpcResponseId,
        transportKind: 'v2_permissions',
        request: mapPermissionsApprovalRequest(rpcId, message.params),
      };
    case 'execCommandApproval':
      return {
        rpcId,
        rpcResponseId,
        transportKind: 'legacy_exec',
        request: mapLegacyExecApprovalRequest(rpcId, message.params),
      };
    case 'applyPatchApproval':
      return {
        rpcId,
        rpcResponseId,
        transportKind: 'legacy_apply_patch',
        request: mapLegacyApplyPatchApprovalRequest(rpcId, message.params),
      };
    default:
      return null;
  }
}

function mapCommandExecutionApprovalRequest(requestId: string, params: any): ProviderApprovalRequest {
  return {
    requestId,
    kind: 'command',
    threadId: String(params?.threadId ?? ''),
    turnId: normalizeNullableString(params?.turnId),
    itemId: normalizeNullableString(params?.itemId),
    reason: normalizeNullableString(params?.reason),
    command: normalizeNullableString(params?.command),
    cwd: normalizeNullableString(params?.cwd),
    availableDecisionKeys: Array.isArray(params?.availableDecisions)
      ? params.availableDecisions.map(normalizeApprovalDecisionKey).filter(Boolean)
      : [],
    execPolicyAmendment: Array.isArray(params?.proposedExecpolicyAmendment)
      ? params.proposedExecpolicyAmendment
        .map((entry: unknown) => String(entry ?? '').trim())
        .filter(Boolean)
      : null,
    networkPermission: normalizeBoolean(params?.additionalPermissions?.network?.enabled),
    fileReadPermissions: normalizeStringList(params?.additionalPermissions?.fileSystem?.read),
    fileWritePermissions: normalizeStringList(params?.additionalPermissions?.fileSystem?.write),
  };
}

function mapFileChangeApprovalRequest(requestId: string, params: any): ProviderApprovalRequest {
  return {
    requestId,
    kind: 'file_change',
    threadId: String(params?.threadId ?? ''),
    turnId: normalizeNullableString(params?.turnId),
    itemId: normalizeNullableString(params?.itemId),
    reason: normalizeNullableString(params?.reason),
    grantRoot: normalizeNullableString(params?.grantRoot),
    availableDecisionKeys: ['accept', 'acceptForSession', 'decline'],
  };
}

function mapPermissionsApprovalRequest(requestId: string, params: any): ProviderApprovalRequest {
  return {
    requestId,
    kind: 'permissions',
    threadId: String(params?.threadId ?? ''),
    turnId: normalizeNullableString(params?.turnId),
    itemId: normalizeNullableString(params?.itemId),
    reason: normalizeNullableString(params?.reason),
    networkPermission: normalizeBoolean(params?.permissions?.network?.enabled),
    fileReadPermissions: normalizeStringList(params?.permissions?.fileSystem?.read),
    fileWritePermissions: normalizeStringList(params?.permissions?.fileSystem?.write),
    availableDecisionKeys: ['accept', 'acceptForSession', 'decline'],
  };
}

function mapLegacyExecApprovalRequest(requestId: string, params: any): ProviderApprovalRequest {
  return {
    requestId,
    kind: 'command',
    threadId: String(params?.conversationId ?? ''),
    turnId: null,
    itemId: normalizeNullableString(params?.approvalId) ?? normalizeNullableString(params?.callId),
    reason: normalizeNullableString(params?.reason),
    command: Array.isArray(params?.command)
      ? params.command.map((entry: unknown) => String(entry ?? '').trim()).filter(Boolean).join(' ')
      : null,
    cwd: normalizeNullableString(params?.cwd),
    availableDecisionKeys: ['accept', 'acceptForSession', 'decline'],
  };
}

function mapLegacyApplyPatchApprovalRequest(requestId: string, params: any): ProviderApprovalRequest {
  return {
    requestId,
    kind: 'file_change',
    threadId: String(params?.conversationId ?? ''),
    turnId: null,
    itemId: normalizeNullableString(params?.callId),
    reason: normalizeNullableString(params?.reason),
    fileChanges: params?.fileChanges && typeof params.fileChanges === 'object'
      ? Object.keys(params.fileChanges).filter(Boolean)
      : [],
    grantRoot: normalizeNullableString(params?.grantRoot),
    availableDecisionKeys: ['accept', 'acceptForSession', 'decline'],
  };
}

function buildApprovalResponseResult(pending: PendingApproval, option: 1 | 2 | 3): any {
  switch (pending.transportKind) {
    case 'v2_command':
      return {
        decision: buildV2CommandApprovalDecision(pending.request, option),
      };
    case 'v2_file_change':
      return {
        decision: buildV2FileChangeApprovalDecision(option),
      };
    case 'v2_permissions':
      return buildV2PermissionsApprovalDecision(pending.request, option);
    case 'legacy_exec':
    case 'legacy_apply_patch':
      return {
        decision: buildLegacyReviewDecision(option),
      };
    default:
      throw new Error(`Unsupported approval transport: ${pending.transportKind}`);
  }
}

function createApprovedExecution(
  pending: PendingApproval,
  option: 1 | 2 | 3,
  now: number,
): ApprovedExecution | null {
  if (option === 3) {
    return null;
  }
  return {
    requestId: pending.rpcId,
    kind: pending.request.kind,
    threadId: pending.request.threadId,
    turnId: pending.request.turnId,
    itemId: pending.request.itemId,
    command: pending.request.command ?? null,
    approvedAt: now,
    lastSignalAt: now,
    lastSignalKind: 'approval_response_sent',
    signalCount: 0,
    completedAt: null,
    lastObservedTurnSnapshotKey: null,
  };
}

function buildV2CommandApprovalDecision(request: ProviderApprovalRequest, option: 1 | 2 | 3): any {
  if (option === 1) {
    return 'accept';
  }
  if (option === 2) {
    if (
      request.execPolicyAmendment
      && request.execPolicyAmendment.length > 0
      && request.availableDecisionKeys?.includes('acceptWithExecpolicyAmendment')
    ) {
      return {
        acceptWithExecpolicyAmendment: {
          execpolicy_amendment: request.execPolicyAmendment,
        },
      };
    }
    if (request.availableDecisionKeys?.includes('acceptForSession')) {
      return 'acceptForSession';
    }
    throw new Error('Current approval request does not support session-wide approval');
  }
  if (request.availableDecisionKeys?.includes('decline')) {
    return 'decline';
  }
  if (request.availableDecisionKeys?.includes('cancel')) {
    return 'cancel';
  }
  throw new Error('Current approval request does not support denial');
}

function buildV2FileChangeApprovalDecision(option: 1 | 2 | 3): string {
  if (option === 1) {
    return 'accept';
  }
  if (option === 2) {
    return 'acceptForSession';
  }
  return 'decline';
}

function buildV2PermissionsApprovalDecision(request: ProviderApprovalRequest, option: 1 | 2 | 3) {
  return {
    permissions: option === 3
      ? {}
      : {
        ...(request.networkPermission != null ? {
          network: {
            enabled: request.networkPermission,
          },
        } : {}),
        ...(request.fileReadPermissions?.length || request.fileWritePermissions?.length ? {
          fileSystem: {
            read: request.fileReadPermissions ?? [],
            write: request.fileWritePermissions ?? [],
          },
        } : {}),
      },
    scope: option === 2 ? 'session' : 'turn',
  };
}

function buildLegacyReviewDecision(option: 1 | 2 | 3): any {
  if (option === 1) {
    return 'approved';
  }
  if (option === 2) {
    return 'approved_for_session';
  }
  return 'denied';
}

function normalizeApprovalDecisionKey(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (!value || typeof value !== 'object') {
    return '';
  }
  const entries = Object.entries(value);
  if (entries.length !== 1) {
    return '';
  }
  return String(entries[0]?.[0] ?? '').trim();
}

function classifyApprovedExecutionSignal(method: unknown): string | null {
  const normalized = String(method ?? '').replace(/[^a-z]/gi, '').toLowerCase();
  switch (normalized) {
    case 'itemstarted':
      return 'item_started';
    case 'itemcompleted':
      return 'item_completed';
    case 'threadstatuschanged':
      return 'thread_status_changed';
    case 'turnstarted':
      return 'turn_started';
    case 'turncompleted':
      return 'turn_completed';
    case 'serverrequestresolved':
      return 'server_request_resolved';
    default:
      return isAgentDeltaNotificationMethod(normalized) ? 'assistant_delta' : null;
  }
}

function isThreadLevelApprovedExecutionSignal(signalKind: string): boolean {
  return signalKind === 'thread_status_changed'
    || signalKind === 'turn_completed'
    || signalKind === 'server_request_resolved';
}

function summarizeApprovedExecution(entry: ApprovedExecution) {
  return {
    requestId: entry.requestId,
    kind: entry.kind,
    threadId: entry.threadId,
    turnId: entry.turnId,
    itemId: entry.itemId,
    commandPreview: truncateDebugText(entry.command, 120),
    approvedAt: entry.approvedAt,
    lastSignalAt: entry.lastSignalAt,
    lastSignalKind: entry.lastSignalKind,
    signalCount: entry.signalCount,
    completedAt: entry.completedAt,
  };
}

function summarizeApprovedExecutionSignal(entry: ApprovedExecution, signalKind: string) {
  return {
    requestId: entry.requestId,
    threadId: entry.threadId,
    turnId: entry.turnId,
    itemId: entry.itemId,
    signalKind,
    signalCount: entry.signalCount,
    commandPreview: truncateDebugText(entry.command, 120),
    completedAt: entry.completedAt,
  };
}

function normalizeNullableString(value: unknown): string | null {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

function normalizeStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.map((entry) => String(entry ?? '').trim()).filter(Boolean)
    : [];
}

function normalizeCodexAppServerTransport(value: unknown): CodexAppServerTransport {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'stdio' || normalized === 'websocket') {
    return normalized;
  }
  return 'auto';
}

function normalizeBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function formatConfigKeyPath(segments: string[]): string {
  return segments
    .map((segment) => {
      const value = String(segment ?? '').trim();
      if (/^[A-Za-z0-9_]+$/u.test(value)) {
        return value;
      }
      return `"${value.replace(/\\/gu, '\\\\').replace(/"/gu, '\\"')}"`;
    })
    .join('.');
}

function serializeCollaborationMode({ collaborationMode, model, effort, developerInstructions = '' }: any) {
  if (!collaborationMode) {
    return null;
  }
  const settings: any = {
    developer_instructions: developerInstructions,
  };
  if (typeof model === 'string' && model.trim()) {
    settings.model = model;
  }
  if (effort) {
    settings.reasoning_effort = effort;
  }
  if (collaborationMode === 'default') {
    return {
      mode: 'default',
      settings,
    };
  }
  return {
    mode: collaborationMode,
    settings,
  };
}

export function createNoopLogger() {
  return {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
}

export function createStderrLogger({
  envVar = 'CODEXBRIDGE_DEBUG_WEIXIN',
}: {
  envVar?: string;
} = {}) {
  if (process.env[envVar] !== '1') {
    return createNoopLogger();
  }
  return {
    debug(message: string) {
      writeSequencedStderrLine(message);
    },
    info(message: string) {
      writeSequencedStderrLine(message);
    },
    warn(message: string) {
      writeSequencedStderrLine(message);
    },
    error(message: string) {
      writeSequencedStderrLine(message);
    },
  };
}

function normalizeFeatureList(features: string[]): string[] {
  const normalized = [];
  const seen = new Set<string>();
  for (const feature of features) {
    if (typeof feature !== 'string') {
      continue;
    }
    const value = feature.trim();
    if (!value || seen.has(value)) {
      continue;
    }
    seen.add(value);
    normalized.push(value);
  }
  return normalized;
}

function summarizeTurnInput(input: CodexTurnInput[]) {
  return input.map((item) => {
    if (item.type === 'audio') return { type: 'audio' };
    if (item.type === 'text') {
      return {
        type: item.type,
        textPreview: truncateDebugText(item.text, 160),
      };
    }
    return {
      type: item.type,
      path: item.path,
    };
  });
}

function summarizeRpcParams(method: string, params: any) {
  switch (method) {
    case 'turn/steer':
      return { threadId: params.threadId, expectedTurnId: params.expectedTurnId };
    case 'thread/goal/get':
    case 'thread/goal/clear':
    case 'thread/archive':
    case 'thread/unarchive':
      return {
        threadId: String(params?.threadId ?? ''),
      };
    case 'thread/goal/set':
      return {
        threadId: String(params?.threadId ?? ''),
        hasObjective: typeof params?.objective === 'string',
        status: typeof params?.status === 'string' ? params.status : null,
      };
    case 'thread/compact/start':
      return {
        threadId: String(params?.threadId ?? ''),
      };
    case 'thread/read':
      return {
        threadId: String(params?.threadId ?? ''),
        includeTurns: Boolean(params?.includeTurns),
      };
    case 'thread/start':
      return {
        cwd: params?.cwd ?? null,
        title: params?.title ?? null,
        model: params?.model ?? null,
        serviceTier: params?.serviceTier ?? null,
        sandbox: params?.sandbox ?? null,
        approvalPolicy: params?.approvalPolicy ?? null,
        ephemeral: params?.ephemeral ?? null,
      };
    case 'turn/start':
      return {
        threadId: String(params?.threadId ?? ''),
        cwd: params?.cwd ?? null,
        model: typeof params?.model === 'string' ? params.model : null,
        serviceTier: typeof params?.serviceTier === 'string' ? params.serviceTier : null,
        effort: typeof params?.effort === 'string' ? params.effort : null,
        approvalPolicy: typeof params?.approvalPolicy === 'string' ? params.approvalPolicy : null,
        sandboxPolicy: params?.sandboxPolicy ?? null,
        settings: summarizePlainObject(params?.settings ?? null),
        collaborationMode: params?.collaborationMode?.mode ?? null,
        inputSummary: summarizeTurnInput(Array.isArray(params?.input) ? params.input : []),
      };
    case 'turn/interrupt':
      return {
        threadId: String(params?.threadId ?? ''),
        turnId: String(params?.turnId ?? ''),
      };
    default:
      return summarizePlainObject(params);
  }
}

function summarizeRpcResult(method: string, result: any) {
  switch (method) {
    case 'thread/goal/get':
    case 'thread/goal/set':
      return result?.goal ? {
        threadId: result.goal.threadId ?? result.goal.thread_id ?? null,
        status: typeof result.goal.status === 'string' ? result.goal.status : 'unknown',
      } : null;
    case 'thread/goal/clear':
      return {
        cleared: result?.cleared === true,
      };
    case 'thread/compact/start':
      return summarizePlainObject(result);
    case 'thread/archive':
      return {};
    case 'thread/unarchive':
      return {
        threadId: String(result?.thread?.id ?? ''),
      };
    case 'thread/read':
      return summarizeThreadReadResult(result?.thread ?? null);
    case 'thread/start':
      return {
        threadId: String(result?.thread?.id ?? ''),
        cwd: result?.cwd ?? null,
      };
    case 'turn/start':
      return {
        turnId: String(result?.turn?.id ?? ''),
        status: String(result?.turn?.status ?? ''),
      };
    default:
      return summarizePlainObject(result);
  }
}

function summarizeNotificationMessage(message: any) {
  const errorMessage = isErrorNotificationMethod(message?.method)
    ? extractNotificationErrorMessage(message)
    : null;
  return {
    method: String(message?.method ?? ''),
    id: 'id' in (message ?? {}) ? String(message.id ?? '') : null,
    threadId: extractThreadIdFromNotification(message),
    turnId: extractNotificationTurnId(message?.params ?? null),
    itemId: extractItemId(message?.params ?? null),
    eventType: typeof message?.params?.event?.type === 'string'
      ? message.params.event.type
      : null,
    errorMessage: truncateDebugText(errorMessage, 160),
    outputKind: typeof message?.params?.item?.output_kind === 'string'
      ? message.params.item.output_kind
      : null,
  };
}

function summarizeThreadReadResult(thread: any) {
  if (!thread) {
    return null;
  }
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  return {
    threadId: String(thread?.id ?? ''),
    title: typeof thread?.name === 'string' ? thread.name : null,
    path: typeof thread?.path === 'string' ? thread.path : null,
    turnCount: turns.length,
    turns: turns.slice(-3).map((turn) => summarizeTurnSnapshot(turn)),
  };
}

function mapThreadGoal(raw: any, threadId: string): ProviderThreadGoal | null {
  if (!raw || typeof raw !== 'object' || (raw.threadId ?? raw.thread_id) !== threadId) {
    return null;
  }
  const objective = typeof raw.objective === 'string' ? raw.objective.trim() : '';
  if (!objective) {
    return null;
  }
  return {
    threadId,
    objective,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown',
    tokenBudget: raw.tokenBudget === null ? null : (Number.isSafeInteger(raw.tokenBudget) && raw.tokenBudget > 0 ? raw.tokenBudget : undefined),
    tokensUsed: Number.isSafeInteger(raw.tokensUsed) && raw.tokensUsed >= 0 ? raw.tokensUsed : null,
    timeUsedSeconds: Number.isSafeInteger(raw.timeUsedSeconds) && raw.timeUsedSeconds >= 0 ? raw.timeUsedSeconds : null,
    createdAt: typeof raw.createdAt === 'string' || Number.isSafeInteger(raw.createdAt) ? String(raw.createdAt) : null,
    updatedAt: typeof raw.updatedAt === 'string' || Number.isSafeInteger(raw.updatedAt) ? String(raw.updatedAt) : null,
  };
}

function summarizeTurnSnapshot(turn: any) {
  if (!turn) {
    return null;
  }
  const items = Array.isArray(turn?.items) ? turn.items : [];
  return {
    id: String(turn?.id ?? ''),
    status: String(turn?.status ?? ''),
    itemCount: items.length,
    visibleItemCount: items.filter((item) => isAssistantVisibleItem(item) || isUserVisibleItem(item)).length,
    outputTextPresent: Boolean(extractTurnOutputText(turn)),
    outputArtifactCount: extractTurnOutputArtifacts(turn).length,
    error: typeof turn?.error === 'string' ? turn.error : null,
  };
}

function summarizeProgressState(progressState: Partial<ProgressState>) {
  return {
    commentaryLength: String(progressState?.commentaryText ?? '').length,
    finalAnswerLength: String(progressState?.finalAnswerText ?? '').length,
    sawAssistantActivity: Boolean(progressState?.sawAssistantActivity),
    lastAssistantActivityAt: progressState?.lastAssistantActivityAt ?? 0,
  };
}

function summarizeSessionState(sessionPath: string | null | undefined, sessionState: {
  hasTaskComplete: boolean;
  lastAgentMessage: string | null;
  toolSuggestionMessage?: string | null;
  outputArtifacts: Array<{ kind?: string | null; path?: string | null }>;
  runtimeError?: string | null;
}) {
  return {
    sessionPath: sessionPath ?? null,
    hasTaskComplete: sessionState.hasTaskComplete,
    lastAgentMessagePreview: truncateDebugText(sessionState.lastAgentMessage, 160),
    toolSuggestionPreview: truncateDebugText(sessionState.toolSuggestionMessage, 160),
    runtimeError: truncateDebugText(sessionState.runtimeError, 160),
    outputArtifactCount: sessionState.outputArtifacts.length,
    outputArtifacts: sessionState.outputArtifacts.map((artifact) => ({
      kind: artifact.kind ?? null,
      path: artifact.path ?? null,
    })),
  };
}

function summarizeTurnResultForDebug(result: ProviderTurnResult) {
  return {
    threadId: result.threadId ?? null,
    turnId: result.turnId ?? null,
    status: result.status ?? null,
    outputState: result.outputState ?? null,
    finalSource: result.finalSource ?? null,
    errorMessage: truncateDebugText(result.errorMessage, 160),
    outputTextPreview: truncateDebugText(result.outputText, 160),
    previewTextPreview: truncateDebugText(result.previewText, 160),
    outputArtifactCount: Array.isArray(result.outputArtifacts) ? result.outputArtifacts.length : 0,
    outputArtifacts: Array.isArray(result.outputArtifacts)
      ? result.outputArtifacts.map((artifact) => ({
        kind: artifact.kind ?? null,
        path: artifact.path ?? null,
        caption: truncateDebugText(artifact.caption, 120),
      }))
      : [],
  };
}

function summarizePlainObject(value: any) {
  if (!value || typeof value !== 'object') {
    return value ?? null;
  }
  const summary: Record<string, unknown> = {};
  Object.keys(value).slice(0, 12).forEach((key) => {
    const raw = value[key];
    if (raw == null || typeof raw === 'number' || typeof raw === 'boolean') {
      summary[key] = raw;
      return;
    }
    if (typeof raw === 'string') {
      summary[key] = truncateDebugText(raw, 120);
      return;
    }
    if (Array.isArray(raw)) {
      summary[key] = { length: raw.length };
      return;
    }
    summary[key] = { keys: Object.keys(raw).slice(0, 8) };
  });
  return summary;
}

function extractThreadIdFromNotification(message: any): string | null {
  const params = message?.params ?? null;
  if (typeof params?.threadId === 'string') {
    return params.threadId;
  }
  if (typeof params?.thread_id === 'string') {
    return params.thread_id;
  }
  if (typeof params?.conversationId === 'string') {
    return params.conversationId;
  }
  if (typeof params?.item?.threadId === 'string') {
    return params.item.threadId;
  }
  if (typeof params?.thread?.id === 'string') {
    return params.thread.id;
  }
  if (typeof params?.event?.threadId === 'string') {
    return params.event.threadId;
  }
  return null;
}

function extractCompactedThreadIds(message: any): {
  sourceThreadId: string | null;
  nextThreadId: string | null;
} {
  const params = message?.params ?? null;
  const sourceThreadId = normalizeNullableString(
    params?.sourceThreadId
    ?? params?.source_thread_id
    ?? params?.previousThreadId
    ?? params?.previous_thread_id
    ?? params?.oldThreadId
    ?? params?.old_thread_id
    ?? params?.threadId
    ?? params?.thread_id
    ?? params?.fromThreadId
    ?? params?.from_thread_id
    ?? null,
  );
  const nextThreadId = normalizeNullableString(
    params?.newThreadId
    ?? params?.new_thread_id
    ?? params?.compactedThreadId
    ?? params?.compacted_thread_id
    ?? params?.targetThreadId
    ?? params?.target_thread_id
    ?? params?.thread?.id
    ?? null,
  );
  return {
    sourceThreadId,
    nextThreadId,
  };
}

function truncateDebugText(value: unknown, limit = 240): string {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim();
  if (!text) {
    return '';
  }
  return text.length <= limit ? text : `${text.slice(0, limit)}...`;
}

function mapThreadSummary(raw) {
  return {
    threadId: String(raw.id),
    title: raw.name ? String(raw.name) : null,
    cwd: raw.cwd ? String(raw.cwd) : null,
    updatedAt: normalizeTimestamp(raw.updatedAt),
    preview: typeof raw.preview === 'string' ? raw.preview : '',
  };
}

function mapThread(raw, includeTurns) {
  return {
    threadId: String(raw.id),
    title: raw.name ? String(raw.name) : null,
    cwd: raw.cwd ? String(raw.cwd) : null,
    path: raw.path ? String(raw.path) : null,
    updatedAt: normalizeTimestamp(raw.updatedAt),
    preview: typeof raw.preview === 'string' ? raw.preview : '',
    turns: includeTurns && Array.isArray(raw.turns) ? raw.turns.map(mapTurn) : [],
  };
}

function normalizeTimestamp(value) {
  const numeric = Number(value || 0);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return 0;
  }
  return numeric < 10_000_000_000 ? numeric * 1000 : numeric;
}

function mapTurn(raw) {
  return {
    id: String(raw?.id ?? ''),
    status: extractStructuredString(raw?.status),
    error: extractStructuredString(raw?.error),
    items: Array.isArray(raw?.items) ? raw.items.map(mapTurnItem) : [],
  };
}

function mapTurnItem(raw) {
  return {
    type: typeof raw?.type === 'string' ? raw.type : 'unknown',
    role: typeof raw?.role === 'string' ? raw.role : null,
    phase: typeof raw?.phase === 'string' ? raw.phase : null,
    text: extractStructuredText(raw),
    savedPath: extractStructuredString(raw?.savedPath),
    result: extractStructuredString(raw?.result),
  };
}

function mapModel(raw) {
  return {
    ...(Array.isArray(raw.inputModalities)
      ? { inputModalities: raw.inputModalities.filter((v: unknown) => typeof v === 'string') } : {}),
    id: String(raw.id),
    model: String(raw.model),
    displayName: String(raw.displayName || raw.model),
    description: String(raw.description || ''),
    isDefault: Boolean(raw.isDefault),
    supportedReasoningEfforts: Array.isArray(raw.supportedReasoningEfforts)
      ? raw.supportedReasoningEfforts
        .map((entry) => entry?.reasoningEffort)
        .filter((value) => typeof value === 'string')
      : [],
    defaultReasoningEffort: typeof raw.defaultReasoningEffort === 'string' ? raw.defaultReasoningEffort : null,
  };
}

function mapAppServerRateLimits(payload: CodexAppRateLimitsResponse | null | undefined): ProviderUsageReport | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }
  const report: ProviderUsageReport = {
    provider: 'codex',
    accountId: null,
    userId: null,
    email: null,
    plan: null,
    buckets: [],
    credits: null,
  };
  const snapshots: CodexAppRateLimitSnapshot[] = [];
  if (payload.rateLimitsByLimitId && typeof payload.rateLimitsByLimitId === 'object') {
    const keys = Object.keys(payload.rateLimitsByLimitId).sort((a, b) =>
      Number(b === 'codex') - Number(a === 'codex') || a.localeCompare(b));
    for (const key of keys) {
      const snapshot = payload.rateLimitsByLimitId[key];
      if (snapshot && typeof snapshot === 'object') {
        snapshots.push(snapshot);
      }
    }
  }
  if (payload.rateLimits && typeof payload.rateLimits === 'object' &&
    !snapshots.some(item => item.limitId === payload.rateLimits.limitId && (item.primary || item.secondary))) {
    if (payload.rateLimits.limitId || payload.rateLimits.primary || payload.rateLimits.secondary || payload.rateLimits.credits) {
      snapshots.unshift(payload.rateLimits);
    }
  }

  for (const snapshot of snapshots) {
    if (!report.plan && typeof snapshot.planType === 'string' && snapshot.planType.trim()) {
      report.plan = snapshot.planType.trim();
    }
    if (!report.credits && snapshot.credits && typeof snapshot.credits === 'object') {
      report.credits = {
        hasCredits: Boolean(snapshot.credits.hasCredits),
        unlimited: Boolean(snapshot.credits.unlimited),
        balance: typeof snapshot.credits.balance === 'string' && snapshot.credits.balance.trim()
          ? snapshot.credits.balance.trim()
          : null,
      };
    }
    const windows = appServerUsageWindows(snapshot);
    if (!windows.length) {
      continue;
    }
    const limitReached = windows.some((window) => window.usedPercent >= 100);
    report.buckets.push({
      name: appServerBucketName(snapshot),
      allowed: !limitReached,
      limitReached,
      windows,
    });
  }

  return report;
}

function mapSkillToolDependency(raw: CodexAppSkillToolDependency): ProviderSkillToolDependency | null {
  const type = normalizeNullableString(raw?.type);
  const value = normalizeNullableString(raw?.value);
  if (!type || !value) {
    return null;
  }
  return {
    type,
    value,
    command: normalizeNullableString(raw?.command),
    description: normalizeNullableString(raw?.description),
    transport: normalizeNullableString(raw?.transport),
    url: normalizeNullableString(raw?.url),
  };
}

function mapSkillMetadata(raw: CodexAppSkillMetadata): ProviderSkillInfo | null {
  const name = normalizeNullableString(raw?.name);
  const description = normalizeNullableString(raw?.description);
  const skillPath = normalizeNullableString(raw?.path);
  const scope = normalizeNullableString(raw?.scope);
  if (!name || !description || !skillPath || !scope) {
    return null;
  }
  const dependencies = Array.isArray(raw?.dependencies?.tools)
    ? raw.dependencies.tools.map(mapSkillToolDependency).filter(Boolean)
    : [];
  return {
    name,
    description,
    enabled: raw?.enabled !== false,
    path: skillPath,
    scope,
    shortDescription: normalizeNullableString(raw?.interface?.shortDescription)
      ?? normalizeNullableString(raw?.shortDescription),
    displayName: normalizeNullableString(raw?.interface?.displayName),
    defaultPrompt: normalizeNullableString(raw?.interface?.defaultPrompt),
    brandColor: normalizeNullableString(raw?.interface?.brandColor),
    dependencies,
  };
}

function mapSkillErrorInfo(raw: CodexAppSkillErrorInfo): ProviderSkillError | null {
  const skillPath = normalizeNullableString(raw?.path);
  const message = normalizeNullableString(raw?.message);
  if (!skillPath || !message) {
    return null;
  }
  return {
    path: skillPath,
    message,
  };
}

function mapPluginLoadError(raw: CodexAppMarketplaceLoadError): ProviderPluginLoadError | null {
  const marketplacePath = normalizeNullableString(raw?.marketplacePath);
  const message = normalizeNullableString(raw?.message);
  if (!marketplacePath || !message) {
    return null;
  }
  return {
    marketplacePath,
    message,
  };
}

function mapPluginMarketplace(raw: CodexAppPluginMarketplace): ProviderPluginMarketplace | null {
  const name = normalizeNullableString(raw?.name);
  if (!name) {
    return null;
  }
  return {
    name,
    path: normalizeNullableString(raw?.path),
    displayName: normalizeNullableString(raw?.interface?.displayName),
    plugins: Array.isArray(raw?.plugins)
      ? raw.plugins.map((plugin) => mapPluginSummary(plugin, {
        marketplaceName: name,
        marketplacePath: normalizeNullableString(raw?.path),
        marketplaceDisplayName: normalizeNullableString(raw?.interface?.displayName),
      })).filter(Boolean) as ProviderPluginSummary[]
      : [],
  };
}

function mapPluginSummary(
  raw: CodexAppPluginSummary | null | undefined,
  context: {
    marketplaceName?: string | null;
    marketplacePath?: string | null;
    marketplaceDisplayName?: string | null;
  } = {},
): ProviderPluginSummary | null {
  const id = normalizeNullableString(raw?.id);
  const name = normalizeNullableString(raw?.name);
  if (!id || !name) {
    return null;
  }
  const sourceType = normalizeNullableString((raw?.source as any)?.type);
  const defaultPrompts = Array.isArray(raw?.interface?.defaultPrompt)
    ? raw.interface.defaultPrompt.map((entry) => normalizeNullableString(entry)).filter(Boolean) as string[]
    : [];
  return {
    id,
    name,
    installed: raw?.installed !== false,
    enabled: raw?.enabled !== false,
    installPolicy: normalizeNullableString(raw?.installPolicy) ?? 'AVAILABLE',
    authPolicy: normalizeNullableString(raw?.authPolicy) ?? 'ON_USE',
    marketplaceName: normalizeNullableString(context.marketplaceName) ?? 'unknown',
    marketplacePath: normalizeNullableString(context.marketplacePath),
    marketplaceDisplayName: normalizeNullableString(context.marketplaceDisplayName),
    displayName: normalizeNullableString(raw?.interface?.displayName),
    shortDescription: normalizeNullableString(raw?.interface?.shortDescription),
    longDescription: normalizeNullableString(raw?.interface?.longDescription),
    category: normalizeNullableString(raw?.interface?.category),
    capabilities: Array.isArray(raw?.interface?.capabilities)
      ? raw.interface.capabilities.map((entry) => String(entry ?? '').trim()).filter(Boolean)
      : [],
    developerName: normalizeNullableString(raw?.interface?.developerName),
    brandColor: normalizeNullableString(raw?.interface?.brandColor),
    defaultPrompts,
    websiteUrl: normalizeNullableString(raw?.interface?.websiteUrl),
    sourceType,
    sourcePath: normalizeNullableString((raw?.source as any)?.path),
    sourceRemoteMarketplaceName: normalizeNullableString((raw?.source as any)?.marketplaceName),
  };
}

function mapPluginSkillSummary(raw: CodexAppPluginSkillSummary): ProviderPluginSkillSummary | null {
  const name = normalizeNullableString(raw?.name);
  const skillPath = normalizeNullableString(raw?.path);
  const description = normalizeNullableString(raw?.description);
  if (!name || !skillPath || !description) {
    return null;
  }
  return {
    name,
    path: skillPath,
    description,
    enabled: raw?.enabled !== false,
    shortDescription: normalizeNullableString(raw?.shortDescription),
    displayName: normalizeNullableString(raw?.interface?.displayName),
  };
}

function mapPluginAppSummary(raw: CodexAppPluginAppSummary): ProviderPluginAppSummary | null {
  const id = normalizeNullableString(raw?.id);
  const name = normalizeNullableString(raw?.name);
  if (!id || !name) {
    return null;
  }
  return {
    id,
    name,
    needsAuth: Boolean(raw?.needsAuth),
    description: normalizeNullableString(raw?.description),
    installUrl: normalizeNullableString(raw?.installUrl),
  };
}

function mapPluginDetail(
  raw: CodexAppPluginDetail | null | undefined,
  fallback: {
    marketplaceName?: string | null;
    marketplacePath?: string | null;
  } = {},
): ProviderPluginDetail | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const summary = mapPluginSummary(raw.summary ?? null, {
    marketplaceName: normalizeNullableString(raw?.marketplaceName) ?? normalizeNullableString(fallback.marketplaceName),
    marketplacePath: normalizeNullableString(raw?.marketplacePath) ?? normalizeNullableString(fallback.marketplacePath),
  });
  if (!summary) {
    return null;
  }
  return {
    summary,
    marketplaceName: normalizeNullableString(raw?.marketplaceName) ?? summary.marketplaceName,
    marketplacePath: normalizeNullableString(raw?.marketplacePath) ?? summary.marketplacePath,
    description: normalizeNullableString(raw?.description),
    apps: Array.isArray(raw?.apps) ? raw.apps.map(mapPluginAppSummary).filter(Boolean) as ProviderPluginAppSummary[] : [],
    mcpServers: Array.isArray(raw?.mcpServers) ? raw.mcpServers.map((entry) => String(entry ?? '').trim()).filter(Boolean) : [],
    skills: Array.isArray(raw?.skills) ? raw.skills.map(mapPluginSkillSummary).filter(Boolean) as ProviderPluginSkillSummary[] : [],
  };
}

function mapAppInfo(raw: CodexAppInfo): ProviderAppInfo | null {
  const id = normalizeNullableString(raw?.id);
  const name = normalizeNullableString(raw?.name);
  if (!id || !name) {
    return null;
  }
  const categories = Array.isArray(raw?.appMetadata?.categories)
    ? raw.appMetadata.categories.map((entry) => normalizeNullableString(entry)).filter(Boolean) as string[]
    : [];
  return {
    id,
    name,
    description: normalizeNullableString(raw?.description),
    installUrl: normalizeNullableString(raw?.installUrl),
    isAccessible: Boolean(raw?.isAccessible),
    isEnabled: raw?.isEnabled !== false,
    pluginDisplayNames: Array.isArray(raw?.pluginDisplayNames)
      ? raw.pluginDisplayNames.map((entry) => String(entry ?? '').trim()).filter(Boolean)
      : [],
    categories,
    developer: normalizeNullableString(raw?.appMetadata?.developer)
      ?? normalizeNullableString(raw?.branding?.developer),
  };
}

function mapMcpServerStatus(raw: CodexAppMcpServerStatus): ProviderMcpServerStatus | null {
  const name = normalizeNullableString(raw?.name);
  if (!name) {
    return null;
  }
  return {
    name,
    isEnabled: raw?.isEnabled !== false,
    authStatus: normalizeNullableString(raw?.authStatus) ?? 'unsupported',
    toolCount: raw?.tools && typeof raw.tools === 'object' ? Object.keys(raw.tools).length : 0,
    resourceCount: Array.isArray(raw?.resources) ? raw.resources.length : 0,
    resourceTemplateCount: Array.isArray(raw?.resourceTemplates) ? raw.resourceTemplates.length : 0,
  };
}

function appServerBucketName(snapshot: CodexAppRateLimitSnapshot): string {
  if (typeof snapshot.limitName === 'string' && snapshot.limitName.trim()) {
    return snapshot.limitName.trim();
  }
  if (typeof snapshot.limitId === 'string' && snapshot.limitId.trim()) {
    return snapshot.limitId.trim();
  }
  return 'Rate limit';
}

function appServerUsageWindows(snapshot: CodexAppRateLimitSnapshot) {
  const windows: ProviderUsageWindow[] = [];
  const nowSeconds = Math.floor(Date.now() / 1000);
  for (const [name, window] of [['Primary', snapshot.primary], ['Secondary', snapshot.secondary]] as const) {
    const used = window?.usedPercent;
    if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) continue;
    const duration = window.windowDurationMins;
    const reset = window.resetsAt;
    const resetAtUnix = Number.isSafeInteger(reset) && reset > nowSeconds && reset < 1e11 ? reset : null;
    windows.push({
      name, usedPercent: Math.min(100, used),
      windowSeconds: Number.isSafeInteger(duration) && duration > 0 ? duration * 60 : 0,
      resetAfterSeconds: resetAtUnix == null ? null : resetAtUnix - nowSeconds,
      resetAtUnix,
    });
  }
  return windows;
}

function mergeModelCatalog(baseModels, overlayModels) {
  if (overlayModels.length === 0) {
    return baseModels;
  }
  const overlayKeys = new Set(overlayModels.map((model) => model.model));
  const hasOverlayDefault = overlayModels.some((model) => model.isDefault);
  const merged = overlayModels.map((overlay) => {
    const base = baseModels.find((model) => model.model === overlay.model) ?? null;
    return {
      ...(base ?? {}),
      ...overlay,
      isDefault: overlay.isDefault || (!hasOverlayDefault && Boolean(base?.isDefault)),
    };
  });
  for (const base of baseModels) {
    if (!overlayKeys.has(base.model)) {
      merged.push({
        ...base,
        isDefault: hasOverlayDefault ? false : base.isDefault,
      });
    }
  }
  return merged;
}

function mapSandboxPolicy(mode) {
  if (mode === 'read-only') {
    return { type: 'readOnly' };
  }
  if (mode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  return { type: 'workspaceWrite' };
}

const TERMINAL_TURN_STATUS_KEYS = new Set([
  'completed',
  'complete',
  'succeeded',
  'success',
  'finished',
  'failed',
  'error',
  'timedout',
  'timeout',
  'interrupted',
  'cancelled',
  'canceled',
  'aborted',
]);

function normalizeTurnStatusKey(status) {
  return String(status ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
}

function isTurnTerminal(status) {
  const normalized = normalizeTurnStatusKey(status);
  return Boolean(normalized) && TERMINAL_TURN_STATUS_KEYS.has(normalized);
}

function isThreadMaterializationPendingError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /not materialized yet/i.test(message)
    || /includeTurns is unavailable before first user message/i.test(message)
    || /empty session file/i.test(message);
}

function isIncludeTurnsUnsupportedError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /ephemeral threads do not support includeTurns/i.test(message)
    || /\blist_turns is not supported yet\b/i.test(message);
}

function isRequestTimeoutError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /Timed out waiting for Codex JSON-RPC response to /i.test(message);
}

function isTerminalNotificationForThread(
  notification: any,
  threadId: string,
  turnId: string,
): boolean {
  if (extractThreadIdFromNotification(notification) !== threadId) {
    return false;
  }
  const method = String(notification?.method ?? '').replace(/[^a-z]/gi, '').toLowerCase();
  if (method === 'turncompleted') {
    const id = extractNotificationTurnId(notification.params);
    return !id || id === turnId;
  }
  return false;
}

function isErrorNotificationForThreadTurn(
  notification: any,
  threadId: string,
  turnId: string,
): boolean {
  if (!notification || !isErrorNotificationMethod(notification.method)) {
    return false;
  }
  if (extractThreadIdFromNotification(notification) !== threadId) {
    return false;
  }
  const notificationTurnId = extractNotificationTurnId(notification?.params ?? null);
  return !notificationTurnId || notificationTurnId === turnId;
}

function isErrorNotificationMethod(method: unknown): boolean {
  const normalized = String(method ?? '').replace(/[^a-z]/gi, '').toLowerCase();
  return normalized === 'error'
    || normalized === 'streamerror'
    || normalized.endsWith('error');
}

function extractNotificationErrorMessage(notification: any): string | null {
  const params = notification?.params ?? null;
  const message = extractTextCandidate(params?.error)
    ?? extractTextCandidate(params?.message)
    ?? extractTextCandidate(params?.details)
    ?? extractTextCandidate(params?.event?.error)
    ?? extractTextCandidate(params?.event?.message)
    ?? extractTextCandidate(params?.event?.details)
    ?? extractTextCandidate(params?.event?.msg)
    ?? extractTextCandidate(params?.msg?.error)
    ?? extractTextCandidate(params?.msg?.message)
    ?? extractTextCandidate(params?.msg?.details)
    ?? extractTextCandidate(params?.msg)
    ?? extractTextCandidate(notification?.error);
  return typeof message === 'string' && message.trim() ? message.trim() : null;
}

function isTransientNotificationErrorMessage(message: string | null): boolean {
  if (!message) {
    return false;
  }
  const normalized = message.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!normalized) {
    return false;
  }
  const hasAttemptCounter = /\b\d+\s*\/\s*\d+\b/.test(normalized);
  const looksLikeRetry =
    /\breconnecting\b/.test(normalized)
    || /\bretrying\b/.test(normalized)
    || /\bretry\b/.test(normalized);
  const looksTerminal =
    /\b(exhausted|failed|failure|fatal|giving up|unavailable|forbidden|unauthorized)\b/.test(normalized)
    || /\bhttp\s+\d{3}\b/.test(normalized);
  if (hasAttemptCounter && looksLikeRetry && !looksTerminal) {
    return true;
  }
  return /\b(stream|connection|socket)\b.*\b(disconnected|closed|reset)\b.*\bretrying\b/.test(normalized);
}

function computeTerminalSettleMs(timeoutMs) {
  const numericTimeout = Number(timeoutMs || 0);
  if (!Number.isFinite(numericTimeout) || numericTimeout <= 0) {
    return 60_000;
  }
  return Math.min(60_000, Math.max(10_000, Math.floor(numericTimeout / 2)));
}

function computeApprovedExecutionIdleLimitMs(timeoutMs) {
  const numericTimeout = Number(timeoutMs || 0);
  if (!Number.isFinite(numericTimeout) || numericTimeout <= 0) {
    return 300_000;
  }
  return Math.min(Math.max(180_000, Math.floor(numericTimeout / 3)), 300_000);
}

function buildApprovedExecutionStallError({
  entry,
  idleMs,
}: {
  entry: ApprovedExecution;
  idleMs: number;
}) {
  const idleSeconds = Math.max(1, Math.round(idleMs / 1000));
  const kindLabel = entry.kind === 'command'
    ? 'command'
    : entry.kind === 'file_change'
      ? 'file change'
      : 'permission grant';
  const commandSuffix = entry.command
    ? ` (${truncateDebugText(entry.command, 120)})`
    : '';
  if (entry.signalCount === 0) {
    return `Approval was accepted, but the approved ${kindLabel}${commandSuffix} produced no follow-up signal for ${idleSeconds} seconds. The provider may be stuck; use /retry to try again.`;
  }
  return `Approval was accepted, but the approved ${kindLabel}${commandSuffix} stopped making progress after ${entry.lastSignalKind} and stayed idle for ${idleSeconds} seconds. The provider may be stuck; use /retry to try again.`;
}

const INTERRUPTED_PATTERN = /interrupt|interrupted|cancel(?:led)?|aborted?|stopped by user|用户中断|已中断/i;

function classifyTurnCompletionState(turn) {
  const haystack = `${String(turn?.status ?? '')}\n${String(turn?.error ?? '')}`.trim();
  if (!haystack) {
    return 'unknown';
  }
  if (INTERRUPTED_PATTERN.test(haystack)) {
    return 'interrupted';
  }
  return 'other';
}

function extractTurnOutputText(turn) {
  return turn.items
    .filter((item) =>
      isAssistantVisibleItem(item)
      && classifyAgentOutput(extractAgentPhase(item), true) === 'final_answer')
    .map((item) => item.text)
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function extractTurnCommentaryText(turn) {
  return turn.items
    .filter((item) =>
      isAssistantVisibleItem(item)
      && classifyAgentOutput(extractAgentPhase(item), true) !== 'final_answer')
    .map((item) => item.text)
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function resolveTurnPreviewText(turn, progressState: Partial<ProgressState> = {}) {
  return progressState.finalAnswerText
    || progressState.commentaryText
    || extractTurnCommentaryText(turn);
}

function extractTurnOutputArtifacts(turn) {
  const seen = new Set<string>();
  return turn.items
    .flatMap((item) => extractOutputArtifactFromItem(item))
    .filter((item) => {
      const key = `${item.kind}:${item.path}`;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
}

function normalizeLegacyImageMedia(artifacts) {
  return artifacts.filter((artifact) => artifact?.kind === 'image');
}

function extractOutputArtifactFromItem(item) {
  const savedPath = typeof item?.savedPath === 'string' ? item.savedPath.trim() : '';
  if (savedPath && fs.existsSync(savedPath)) {
    return [buildArtifactFromFilePath(savedPath)];
  }
  const result = typeof item?.result === 'string' ? item.result.trim() : '';
  if (result && isLocalFilePath(result) && fs.existsSync(result)) {
    return [buildArtifactFromFilePath(result)];
  }
  if (isRemoteImageUrl(result)) {
    return [{
      kind: 'image' as const,
      path: result,
      displayName: path.basename(new URL(result).pathname) || null,
      mimeType: inferMimeTypeFromPath(result),
      sizeBytes: null,
      caption: null,
      source: 'provider_native' as const,
      turnId: null,
    }];
  }
  if (String(item?.type ?? '') === 'imageGeneration') {
    const inlineImage = decodeInlineImagePayload(result);
    if (inlineImage) {
      const outputPath = materializeInlineImage(savedPath, inlineImage);
      if (outputPath) {
        return [buildArtifactFromFilePath(outputPath)];
      }
    }
  }
  return [];
}

function buildArtifactFromFilePath(filePath) {
  const normalizedPath = String(filePath ?? '').trim();
  const kind = inferArtifactKindFromPath(normalizedPath);
  let sizeBytes = null;
  try {
    sizeBytes = fs.statSync(normalizedPath).size;
  } catch {
    sizeBytes = null;
  }
  return {
    kind,
    path: normalizedPath,
    displayName: path.basename(normalizedPath) || null,
    mimeType: inferMimeTypeFromPath(normalizedPath),
    sizeBytes,
    caption: null,
    source: 'provider_native' as const,
    turnId: null,
  };
}

function inferArtifactKindFromPath(filePath) {
  const extension = path.extname(String(filePath ?? '')).toLowerCase();
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(extension)) {
    return 'image';
  }
  if (['.mp4', '.mov', '.mkv', '.webm'].includes(extension)) {
    return 'video';
  }
  if (['.mp3', '.wav', '.ogg', '.m4a', '.flac', '.amr'].includes(extension)) {
    return 'audio';
  }
  return 'file';
}

function inferMimeTypeFromPath(filePath) {
  const extension = path.extname(String(filePath ?? '')).toLowerCase();
  return ({
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.bmp': 'image/bmp',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.csv': 'text/csv',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
    '.json': 'application/json',
    '.html': 'text/html',
    '.zip': 'application/zip',
    '.tar': 'application/x-tar',
    '.gz': 'application/gzip',
    '.tgz': 'application/gzip',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.ogg': 'audio/ogg',
    '.m4a': 'audio/mp4',
  })[extension] ?? null;
}

function isLocalFilePath(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized) {
    return false;
  }
  if (/^(?:https?:)?\/\//iu.test(normalized)) {
    return false;
  }
  if (/^data:/iu.test(normalized)) {
    return false;
  }
  return path.isAbsolute(normalized);
}

function extractAllAssistantVisibleText(turn) {
  return turn.items
    .filter((item) => isAssistantVisibleItem(item))
    .map((item) => item.text)
    .filter(Boolean)
    .join('\n\n')
    .trim();
}

function isRemoteImageUrl(value) {
  return /^https?:\/\/\S+/iu.test(String(value ?? ''));
}

function decodeInlineImagePayload(value) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    return null;
  }
  const dataUrlMatch = raw.match(/^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/iu);
  const base64 = dataUrlMatch?.[2] ?? (looksLikeBase64Image(raw) ? raw : '');
  if (!base64) {
    return null;
  }
  try {
    const buffer = Buffer.from(base64.replace(/\s+/g, ''), 'base64');
    return buffer.length > 0 ? buffer : null;
  } catch {
    return null;
  }
}

function looksLikeBase64Image(value) {
  const normalized = String(value ?? '').replace(/\s+/g, '');
  if (!normalized || normalized.length < 64 || normalized.length % 4 !== 0) {
    return false;
  }
  return /^[A-Za-z0-9+/=]+$/u.test(normalized);
}

function materializeInlineImage(savedPath, buffer) {
  if (savedPath) {
    try {
      fs.mkdirSync(path.dirname(savedPath), { recursive: true });
      fs.writeFileSync(savedPath, buffer);
      return savedPath;
    } catch {
      return null;
    }
  }
  try {
    const fallbackPath = path.join(os.tmpdir(), `codexbridge-inline-image-${Date.now()}.png`);
    fs.writeFileSync(fallbackPath, buffer);
    return fallbackPath;
  } catch {
    return null;
  }
}

function inspectTurnCompletionFromSessionPath(sessionPath, turnId) {
  if (!sessionPath || !turnId || !fs.existsSync(sessionPath)) {
    return {
      hasTaskComplete: false,
      lastAgentMessage: null,
      toolSuggestionMessage: null,
      outputArtifacts: [],
      runtimeError: null,
    };
  }
  try {
    const lines = fs.readFileSync(sessionPath, 'utf8').split('\n');
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]?.trim();
      if (!line) {
        continue;
      }
      let entry = null;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      const payload = entry?.payload ?? null;
      if (entry?.type !== 'event_msg' || payload?.type !== 'task_complete') {
        continue;
      }
      if (String(payload.turn_id ?? '') !== turnId) {
        continue;
      }
      const lastAgentMessage = extractTextCandidate(payload.last_agent_message)?.trim() || null;
      const toolSuggestionMessage = findSessionToolSuggestionMessageForTurn(lines, index, turnId);
      const runtimeError = findSessionRuntimeErrorForTurn(lines, index, turnId);
      return inspectSessionTurnArtifacts(lines, index, {
        hasTaskComplete: true,
        lastAgentMessage,
        toolSuggestionMessage,
        runtimeError,
      });
    }
  } catch {
    return {
      hasTaskComplete: false,
      lastAgentMessage: null,
      toolSuggestionMessage: null,
      outputArtifacts: [],
      runtimeError: null,
    };
  }
  return {
    hasTaskComplete: false,
    lastAgentMessage: null,
    toolSuggestionMessage: null,
    outputArtifacts: [],
    runtimeError: null,
  };
}

function findSessionToolSuggestionMessageForTurn(lines: string[], taskCompleteIndex: number, turnId: string): string | null {
  for (let index = taskCompleteIndex - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    let entry: any = null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry?.payload ?? null;
    if (entry?.type === 'turn_context' && String(payload?.turn_id ?? '') === turnId) {
      break;
    }
    if (entry?.type === 'event_msg' && payload?.type === 'task_started' && String(payload?.turn_id ?? '') === turnId) {
      break;
    }
    if (entry?.type !== 'response_item') {
      continue;
    }
    const suggestion = extractToolSuggestResponseItemText(payload);
    if (suggestion) {
      return suggestion;
    }
  }
  return null;
}

function extractToolSuggestResponseItemText(payload: any): string | null {
  if (String(payload?.type ?? '') !== 'function_call' || String(payload?.name ?? '') !== 'tool_suggest') {
    return null;
  }
  let parsedArguments: any = null;
  if (typeof payload?.arguments === 'string') {
    try {
      parsedArguments = JSON.parse(payload.arguments);
    } catch {
      parsedArguments = null;
    }
  } else if (payload?.arguments && typeof payload.arguments === 'object') {
    parsedArguments = payload.arguments;
  }
  const reason = extractTextCandidate(parsedArguments?.suggest_reason)?.trim() || '';
  const toolType = String(parsedArguments?.tool_type ?? '').trim().toLowerCase();
  if (!reason) {
    return null;
  }
  const prefix = toolType === 'connector'
    ? '当前缺少所需连接。'
    : toolType === 'plugin'
      ? '当前缺少所需插件。'
      : '当前缺少所需扩展能力。';
  return `${prefix}\n${reason}\n请先完成对应的安装或认证，再重试原请求。`;
}

function findSessionRuntimeErrorForTurn(lines: string[], taskCompleteIndex: number, turnId: string): string | null {
  for (let index = taskCompleteIndex - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    let entry: any = null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry?.payload ?? null;
    if (entry?.type === 'turn_context') {
      if (String(payload?.turn_id ?? '') === turnId) {
        break;
      }
      continue;
    }
    if (entry?.type !== 'event_msg') {
      continue;
    }
    const eventType = String(payload?.type ?? '');
    if (eventType === 'task_started' && String(payload?.turn_id ?? '') === turnId) {
      break;
    }
    if (eventType === 'token_count') {
      const rateLimitError = describeSessionRateLimitError(payload?.rate_limits ?? payload?.rateLimits ?? null);
      if (rateLimitError) {
        return rateLimitError;
      }
    }
    const message = extractSessionErrorMessage(payload);
    if (message) {
      return message;
    }
  }
  return null;
}

function extractSessionErrorMessage(payload: any): string | null {
  const eventType = String(payload?.type ?? '').toLowerCase();
  if (!/error|failed|failure/.test(eventType)) {
    return null;
  }
  return extractTextCandidate(payload?.message)
    ?? extractTextCandidate(payload?.error)
    ?? extractTextCandidate(payload);
}

function describeSessionRateLimitError(rateLimits: any): string | null {
  if (!rateLimits || typeof rateLimits !== 'object') {
    return null;
  }
  const limitId = normalizeRateLimitString(rateLimits.limit_id ?? rateLimits.limitId) ?? 'codex';
  const credits = rateLimits.credits && typeof rateLimits.credits === 'object'
    ? rateLimits.credits
    : null;
  if (credits) {
    const hasCredits = normalizeRateLimitBoolean(credits.has_credits ?? credits.hasCredits);
    const unlimited = normalizeRateLimitBoolean(credits.unlimited) === true;
    const balance = normalizeRateLimitString(credits.balance);
    if (hasCredits === false && !unlimited) {
      return `Codex subscription credits are exhausted (${limitId} balance ${balance ?? '0'}).`;
    }
  }
  const reachedType = normalizeRateLimitString(rateLimits.rate_limit_reached_type ?? rateLimits.rateLimitReachedType);
  if (reachedType) {
    return `Codex usage limit reached (${limitId}: ${reachedType}).`;
  }
  const primaryUsed = normalizeRateLimitNumber(rateLimits.primary?.used_percent ?? rateLimits.primary?.usedPercent);
  if (primaryUsed !== null && primaryUsed >= 100) {
    return `Codex usage limit reached (${limitId} primary ${Math.round(primaryUsed)}%).`;
  }
  const secondaryUsed = normalizeRateLimitNumber(rateLimits.secondary?.used_percent ?? rateLimits.secondary?.usedPercent);
  if (secondaryUsed !== null && secondaryUsed >= 100) {
    return `Codex usage limit reached (${limitId} weekly ${Math.round(secondaryUsed)}%).`;
  }
  return null;
}

function normalizeRateLimitString(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized ? normalized : null;
}

function normalizeRateLimitBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') {
      return true;
    }
    if (normalized === 'false') {
      return false;
    }
  }
  return null;
}

function normalizeRateLimitNumber(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function inspectSessionTurnArtifacts(lines, taskCompleteIndex, state) {
  const outputArtifacts = [];
  const seenArtifacts = new Set<string>();
  for (let index = taskCompleteIndex - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (!line) {
      continue;
    }
    let entry = null;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = entry?.payload ?? null;
    if (entry?.type === 'event_msg' && payload?.type === 'task_started') {
      break;
    }
    if (entry?.type !== 'event_msg' || payload?.type !== 'image_generation_end') {
      continue;
    }
    const savedPath = typeof payload?.saved_path === 'string' ? payload.saved_path.trim() : '';
    if (!savedPath || !fs.existsSync(savedPath)) {
      continue;
    }
    const artifact = buildArtifactFromFilePath(savedPath);
    const key = `${artifact.kind}:${artifact.path}`;
    if (seenArtifacts.has(key)) {
      continue;
    }
    seenArtifacts.add(key);
    outputArtifacts.unshift(artifact);
  }
  return {
    hasTaskComplete: state.hasTaskComplete,
    lastAgentMessage: state.lastAgentMessage || state.toolSuggestionMessage || null,
    toolSuggestionMessage: state.toolSuggestionMessage ?? null,
    runtimeError: state.runtimeError ?? null,
    outputArtifacts,
  };
}

function buildSessionTaskCompleteResult({
  turnId,
  threadId,
  title,
  status,
  previewText,
  sessionState,
}) {
  return {
    turnId,
    threadId,
    title,
    outputText: sessionState.lastAgentMessage ?? '',
    outputArtifacts: sessionState.outputArtifacts,
    outputMedia: normalizeLegacyImageMedia(sessionState.outputArtifacts),
    outputState: 'complete',
    previewText,
    finalSource: sessionState.outputArtifacts.length > 0
      ? 'session_task_complete_media'
      : 'session_task_complete',
    status,
  };
}

function shouldWaitForSessionTaskMaterialization(sessionState, hasAssistantVisibleItems) {
  return sessionState.hasTaskComplete
    && !hasAssistantVisibleItems
    && !sessionState.lastAgentMessage
    && sessionState.outputArtifacts.length === 0;
}

function shouldWaitForTaskCompleteBeforeMissing(sessionPath, sessionState) {
  return Boolean(String(sessionPath ?? '').trim()) && !sessionState.hasTaskComplete;
}

function shouldWaitForSettledOutputAfterTerminalTurn(turn: any, progressState: Partial<ProgressState> = {}) {
  const visibleItems = turn.items.filter((item) => item.text);
  if (visibleItems.length === 0) {
    return true;
  }
  if (progressState.finalAnswerText) {
    return true;
  }
  return visibleItems.every((item) => {
    if (isUserVisibleItem(item)) {
      return true;
    }
    if (!isAssistantVisibleItem(item)) {
      return false;
    }
    return classifyAgentOutput(extractAgentPhase(item), true) !== 'final_answer';
  });
}

function hasUnsettledAssistantActivity(turn: any, progressState: Partial<ProgressState> = {}) {
  if (progressState.finalAnswerText) {
    return true;
  }
  if (progressState.commentaryText || progressState.sawAssistantActivity) {
    return true;
  }
  return turn.items.some((item) => {
    if (!isAssistantVisibleItem(item)) {
      return false;
    }
    return classifyAgentOutput(extractAgentPhase(item), true) !== 'final_answer' && Boolean(item.text);
  });
}


function buildTurnSnapshotKey(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  return JSON.stringify({
    status: turn?.status ?? '',
    error: turn?.error ?? '',
    items: items.map((item) => ({
      type: item?.type ?? '',
      role: item?.role ?? '',
      phase: item?.phase ?? '',
      text: item?.text ?? '',
    })),
  });
}

function extractProgressUpdate(notification, turnId, itemOutputKinds, progressState) {
  if (!notification || typeof notification.method !== 'string') {
    return null;
  }
  const params = notification.params ?? {};
  const notificationTurnId = extractNotificationTurnId(params);
  if (!notificationTurnId || notificationTurnId !== turnId) {
    return null;
  }
  const method = notification.method;
  if (method === 'item/started' || method === 'item/completed') {
    const item = params?.item ?? params;
    if (!isAssistantVisibleItem(item)) {
      return null;
    }
    const itemId = extractItemId(item);
    const outputKind = classifyAgentOutput(extractAgentPhase(item), method === 'item/completed');
    if (itemId) {
      itemOutputKinds.set(itemId, outputKind);
    }
    if (method === 'item/completed' && outputKind === 'final_answer') {
      const nextText = extractCompletedAgentText(params) ?? item?.text ?? null;
      return buildProgressUpdate(progressState.finalAnswerText, nextText, outputKind);
    }
    return null;
  }
  if (method !== 'item/agentMessage/delta') {
    if (!isAgentDeltaNotificationMethod(method)) {
      return null;
    }
  }
  const delta = extractNotificationDelta(params);
  if (!delta) {
    return null;
  }
  const itemId = extractItemId(params);
  const outputKind = resolveNotificationOutputKind(params, itemId, itemOutputKinds);
  const currentText = outputKind === 'final_answer'
    ? progressState.finalAnswerText
    : progressState.commentaryText;
  return buildProgressUpdate(currentText, `${currentText}${delta}`, outputKind);
}

function extractNotificationTurnId(params) {
  if (typeof params?.turn?.id === 'string' && params.turn.id) return params.turn.id;
  if (typeof params?.turn_id === 'string' && params.turn_id) return params.turn_id;
  const direct = typeof params?.turnId === 'string' ? params.turnId : null;
  if (direct) {
    return direct;
  }
  const nested = typeof params?.item?.turnId === 'string' ? params.item.turnId : null;
  if (nested) {
    return nested;
  }
  return typeof params?.event?.turnId === 'string' ? params.event.turnId : null;
}

function extractNotificationDelta(params) {
  if (typeof params?.delta === 'string' && params.delta) {
    return params.delta;
  }
  if (typeof params?.text === 'string' && params.text) {
    return params.text;
  }
  if (typeof params?.item?.delta === 'string' && params.item.delta) {
    return params.item.delta;
  }
  return null;
}

function extractNotificationPhase(params) {
  if (typeof params?.phase === 'string') {
    return params.phase;
  }
  if (typeof params?.item?.phase === 'string') {
    return params.item.phase;
  }
  return null;
}

function resolveNotificationOutputKind(params, itemId, itemOutputKinds) {
  const explicit = classifyAgentOutput(extractNotificationPhase(params), false);
  if (explicit === 'final_answer') {
    return explicit;
  }
  if (itemId && itemOutputKinds.has(itemId)) {
    return itemOutputKinds.get(itemId);
  }
  return explicit;
}

function buildProgressUpdate(currentText, nextText, outputKind) {
  const normalizedNextText = String(nextText ?? '');
  if (!normalizedNextText) {
    return null;
  }
  const previous = String(currentText ?? '');
  const delta = normalizedNextText.startsWith(previous)
    ? normalizedNextText.slice(previous.length)
    : normalizedNextText;
  if (!delta) {
    return null;
  }
  return {
    text: normalizedNextText,
    delta,
    outputKind,
  };
}

function classifyAgentOutput(phase, completed) {
  if (!phase) {
    return completed ? 'final_answer' : 'commentary';
  }
  const normalized = phase.replace(/[^a-z]/gi, '').toLowerCase();
  if (
    normalized === 'final'
    || normalized === 'answer'
    || normalized === 'response'
    || normalized === 'finalanswer'
    || normalized === 'finalresponse'
  ) {
    return 'final_answer';
  }
  return 'commentary';
}

function normalizeEventItemType(item) {
  return String(item?.type ?? '').replace(/[^a-z]/gi, '').toLowerCase();
}

function normalizeEventItemRole(item) {
  return String(item?.role ?? '').replace(/[^a-z]/gi, '').toLowerCase();
}

function isAssistantVisibleItem(item) {
  const itemType = normalizeEventItemType(item);
  if (itemType === 'agentmessage' || itemType === 'assistantmessage') {
    return true;
  }
  return itemType === 'message' && normalizeEventItemRole(item) === 'assistant';
}

function isUserVisibleItem(item) {
  const itemType = normalizeEventItemType(item);
  if (itemType.includes('user')) {
    return true;
  }
  return itemType === 'message' && normalizeEventItemRole(item) === 'user';
}

function isAgentDeltaNotificationMethod(method) {
  const normalized = String(method ?? '').replace(/[^a-z]/gi, '').toLowerCase();
  return normalized === 'itemagentmessagedelta'
    || normalized === 'itemassistantmessagedelta'
    || normalized === 'itemmessagedelta';
}

function extractItemId(value) {
  const candidates = [value?.itemId, value?.item_id, value?.id, value?.item?.id];
  for (const candidate of candidates) {
    if (candidate !== null && candidate !== undefined && String(candidate).trim()) {
      return String(candidate);
    }
  }
  return null;
}

function extractAgentPhase(value) {
  const candidates = [value?.phase, value?.item?.phase];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate;
    }
  }
  return null;
}

function extractCompletedAgentText(params) {
  if (typeof params?.text === 'string' && params.text) {
    return params.text;
  }
  if (typeof params?.item?.text === 'string' && params.item.text) {
    return params.item.text;
  }
  return null;
}

function extractStructuredText(value) {
  const directText = extractTextCandidate(value?.text)
    ?? extractTextCandidate(value?.content)
    ?? extractTextCandidate(value?.message)
    ?? extractTextCandidate(value?.value);
  return directText ?? extractTextCandidate(value);
}

function extractStructuredString(value) {
  if (typeof value === 'string' && value.trim()) {
    return value;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  return extractTextCandidate(value) ?? extractTextCandidate(value?.message) ?? extractTextCandidate(value?.error);
}

function extractTextCandidate(value) {
  if (typeof value === 'string') {
    return value;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  for (const key of ['text', 'delta', 'content', 'value', 'message']) {
    if (typeof value[key] === 'string') {
      return value[key];
    }
  }
  for (const key of ['parts', 'segments', 'content']) {
    const candidate = value[key];
    if (!Array.isArray(candidate)) {
      continue;
    }
    const text = candidate
      .map((entry) => extractTextCandidate(entry))
      .filter((entry) => typeof entry === 'string')
      .join('');
    if (text) {
      return text;
    }
  }
  return null;
}

function rememberCodexStderrLine(stderrTail: string[], text: string): void {
  stderrTail.push(text);
  while (stderrTail.length > 10) {
    stderrTail.shift();
  }
}

function createCodexAppServerLaunchSpec({
  command,
  args,
  platform,
}: {
  command: string;
  args: string[];
  platform: NodeJS.Platform;
}): {
  command: string;
  args?: string[] | null;
  options?: Record<string, unknown>;
  displayCommand: string;
} {
  return createCodexCliLaunchSpec({ command, args, platform });
}

function createCodexLaunchError({
  command,
  error,
  platform,
}: {
  command: string;
  error: unknown;
  platform: NodeJS.Platform;
}): Error {
  const code = typeof error === 'object' && error && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
  if (code === 'ENOENT' || /spawn .* ENOENT/i.test(message)) {
    const windowsHint = platform === 'win32'
      ? ' Ensure the Codex CLI is installed and reachable on PATH, or set CODEX_REAL_BIN to the full path of codex.exe or codex.cmd.'
      : ' Ensure the Codex CLI is installed and reachable on PATH.';
    return new Error(`Failed to launch Codex app-server with "${command}": command not found.${windowsHint}`);
  }
  return new Error(`Failed to launch Codex app-server with "${command}": ${message}`);
}

function createCodexAppServerExitedError({
  command,
  exitCode,
  stderrTail,
  transportKind = null,
}: {
  command: string;
  exitCode: number;
  stderrTail: string[];
  transportKind?: 'websocket' | 'stdio' | null;
}): Error {
  const detail = stderrTail.length > 0
    ? ` Last stderr: ${stderrTail.join(' | ')}`
    : '';
  const readiness = transportKind === 'websocket'
    ? 'before opening its WebSocket'
    : transportKind === 'stdio'
      ? 'before becoming ready over stdio'
      : 'before becoming ready';
  return new Error(`Codex app-server exited ${readiness} (command: "${command}", exit code: ${exitCode}).${detail}`);
}

function createCodexConnectTimeoutError({
  command,
  url,
  stderrTail,
}: {
  command: string;
  url: string;
  stderrTail: string[];
}): Error {
  const detail = stderrTail.length > 0
    ? ` Last stderr: ${stderrTail.join(' | ')}`
    : '';
  return new Error(`Timed out connecting to ${url} after launching "${command}".${detail}`);
}

async function reservePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to reserve TCP port'));
        return;
      }
      const port = address.port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForChildExit(child: ChildProcess | null, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (!child || child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for Codex child process to exit'));
    }, timeoutMs);
    const onExit = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
    };
    child.on('exit', onExit);
  });
}

async function terminateChildProcess(child: ChildProcess, platform: NodeJS.Platform): Promise<void> {
  if (platform === 'win32' && typeof child.pid === 'number') {
    await terminateWindowsProcessTree(child.pid);
    return;
  }
  child.kill('SIGTERM');
  await waitForChildExit(child, 5000).catch(() => {
    if (child.exitCode === null) {
      child.kill('SIGKILL');
    }
    return waitForChildExit(child, 2000).catch(() => {});
  });
}

function terminateWindowsProcessTree(pid: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const killer = spawn('taskkill', ['/pid', String(pid), '/t', '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.on('error', () => {
      resolve();
    });
    killer.on('exit', () => {
      resolve();
    });
  });
}

export { readCodexAccountIdentity };
