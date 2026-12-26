import { createHash } from 'node:crypto';
import { resolvePreferredModelFromCatalog } from '../shared/model_selection.js';
import { CodexAppClient, createStderrLogger } from './app_client.js';
import {
  extractCodexTokenIdentity,
  readCodexAuthState,
  writeCodexAuthFile,
} from './auth_state.js';
import { refreshOpenAITokens } from './oauth_device.js';
import type { CodexTurnInput } from './app_client.js';
import { CodexCliReviewRunner } from './review_runner.js';
import { buildCodexPermissionRuntimeOverrides } from '../../core/permissions_mode.js';
import { VoiceTargetChanged } from '../../core/weixin_voice.js';
import { resolveReasoningEffortForProvider } from '../shared/thinking_policy.js';
import { buildTurnArtifactDeveloperInstructions } from '../../core/turn_artifacts.js';
import type {
  BridgeSession,
  DeveloperPromptContext,
  DeveloperPromptMode,
  SessionSettings,
  TurnArtifactContext,
} from '../../types/core.js';
import type { InboundAttachment, InboundTextEvent } from '../../types/platform.js';
import type {
  ProviderAppInfo,
  ProviderApprovalRequest,
  ProviderMcpServerStatus,
  ProviderMcpOauthLoginResult,
  ProviderProfile,
  ProviderPluginDetail,
  ProviderPluginInstallResult,
  ProviderPluginsListResult,
  ProviderSkillsListResult,
  ProviderThreadGoal,
  ProviderThreadListResult,
  ProviderThreadStartResult,
  ProviderThreadSummary,
  ProviderTurnProgress,
  ProviderTurnResult,
  ProviderModelInfo,
  ProviderReviewTarget,
  ProviderUsageReport,
  ProviderThreadUsage,
  VoiceInput,
  VoiceTargetResolution,
} from '../../types/provider.js';

type CodexClientLike = any;

interface CodexProviderProfileConfig extends Record<string, unknown> {
  cliBin: string;
  launchCommand?: string | null;
  autolaunch?: boolean;
  codexCliArgs?: string[];
  modelCatalog?: unknown[];
  modelCatalogMode?: 'merge' | 'overlay-only';
  defaultModel?: string | null;
}

type CodexProviderProfile = ProviderProfile & {
  config: CodexProviderProfileConfig;
};

interface CodexProviderPluginOptions {
  clientFactory?: any;
  reviewRunner?: any;
  readAuthState?: typeof readCodexAuthState;
  refreshTokens?: typeof refreshOpenAITokens;
  writeAuthFile?: typeof writeCodexAuthFile;
  now?: () => number;
}

export class CodexProviderPlugin {
  kind: string;

  displayName: string;

  clientFactory: any;

  clients: Map<string, any>;
  private readonly clientAccounts = new WeakMap<object, string>();

  reviewRunner: any;

  readAuthState: typeof readCodexAuthState;

  refreshTokens: typeof refreshOpenAITokens;

  writeAuthFile: typeof writeCodexAuthFile;

  now: () => number;

  constructor({
    clientFactory = (profile) => new CodexAppClient({
      codexCliBin: profile.config.cliBin,
      codexCliArgs: profile.config.codexCliArgs ?? [],
      launchCommand: profile.config.launchCommand ?? null,
      autolaunch: profile.config.autolaunch ?? false,
      modelCatalog: profile.config.modelCatalog ?? [],
      modelCatalogMode: profile.config.modelCatalogMode ?? 'merge',
      logger: createStderrLogger(),
    }),
    reviewRunner = new CodexCliReviewRunner(),
    readAuthState = readCodexAuthState,
    refreshTokens = refreshOpenAITokens,
    writeAuthFile = writeCodexAuthFile,
    now = () => Date.now(),
  }: CodexProviderPluginOptions = {}) {
    this.kind = 'codex';
    this.displayName = 'Codex Engine';
    this.clientFactory = clientFactory;
    this.clients = new Map();
    this.reviewRunner = reviewRunner;
    this.readAuthState = readAuthState;
    this.refreshTokens = refreshTokens;
    this.writeAuthFile = writeAuthFile;
    this.now = now;
  }

  async startThread({
    providerProfile,
    cwd = null,
    title = null,
    ephemeral = null,
    metadata = {},
  }: {
    providerProfile: ProviderProfile;
    cwd?: string | null;
    title?: string | null;
    ephemeral?: boolean | null;
    metadata?: Record<string, unknown>;
  }): Promise<ProviderThreadStartResult> {
    const client = await this.ensureClient(providerProfile);
    const sessionSettings = isSessionSettingsLike(metadata?.sessionSettings)
      ? metadata.sessionSettings
      : null;
    const modelInfo = await this.resolveModelInfo(providerProfile, client, sessionSettings?.model ?? null);
    const permissionOverrides = buildCodexPermissionRuntimeOverrides(sessionSettings);
    return client.startThread({
      cwd,
      title,
      model: modelInfo?.model ?? null,
      approvalPolicy: permissionOverrides.approvalPolicy,
      sandboxMode: permissionOverrides.sandboxMode,
      approvalsReviewer: permissionOverrides.approvalsReviewer,
      ephemeral,
    });
  }

  async readThread({
    providerProfile,
    threadId,
    includeTurns = false,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
    includeTurns?: boolean;
  }): Promise<ProviderThreadSummary | null> {
    const reviewThread = this.reviewRunner?.readThread?.(threadId, includeTurns) ?? null;
    if (reviewThread) {
      return reviewThread;
    }
    const client = await this.ensureClient(providerProfile);
    return client.readThread(threadId, includeTurns);
  }

  private assertGoalAccount(profile: ProviderProfile, client: object) {
    const binding = this.clientAccounts.get(client);
    if (binding && !this.sameAccount(profile, client, binding)) {
      throw new Error('Codex account changed. Reconnect the local profile.');
    }
  }

  private async goalClient(profile: ProviderProfile) {
    const client = await this.ensureClient(profile);
    this.assertGoalAccount(profile, client);
    return client;
  }

  async getThreadGoal({
    providerProfile,
    threadId,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
  }): Promise<ProviderThreadGoal | null> {
    const client = await this.goalClient(providerProfile);
    const goal = await client.getThreadGoal(threadId);
    this.assertGoalAccount(providerProfile, client);
    return goal;
  }

  async prepareGoalActivation({ providerProfile, threadId, sessionSettings }: {
    providerProfile: ProviderProfile; threadId: string; sessionSettings: SessionSettings | null;
  }) {
    const client = await this.goalClient(providerProfile);
    return client.prepareGoalActivation(threadId, buildCodexPermissionRuntimeOverrides(sessionSettings));
  }

  async setThreadGoal({
    providerProfile,
    threadId,
    objective = null,
    status = null,
    origin,
    tokenBudget,
    suppressAutoTurn = false,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
    objective?: string | null;
    status?: string | null;
    origin?: 'user';
    tokenBudget?: number | null;
    suppressAutoTurn?: boolean;
  }): Promise<ProviderThreadGoal | null> {
    const client = await this.goalClient(providerProfile);
    return client.setThreadGoal({
      threadId,
      objective,
      status,
      ...(origin ? { origin } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
      suppressAutoTurn,
    });
  }

  async clearThreadGoal({
    providerProfile,
    threadId,
    origin,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
    origin?: 'user';
  }): Promise<boolean> {
    const client = await this.goalClient(providerProfile);
    return client.clearThreadGoal(threadId, origin);
  }

  async compactThread({
    providerProfile,
    threadId,
    onTurnStarted = null,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
    onTurnStarted?: ((meta: Record<string, unknown>) => Promise<void> | void) | null;
  }) {
    const client = await this.ensureClient(providerProfile);
    return client.compactThread({
      threadId,
      onTurnStarted,
    });
  }

  async listThreads({
    providerProfile,
    limit = 20,
    cursor = null,
    searchTerm = null,
    archived = false,
  }: {
    providerProfile: ProviderProfile;
    limit?: number;
    cursor?: string | null;
    searchTerm?: string | null;
    archived?: boolean | null;
  }): Promise<ProviderThreadListResult> {
    const client = await this.ensureClient(providerProfile);
    return client.listThreads({ limit, cursor, searchTerm, archived: Boolean(archived) });
  }

  async archiveThread({
    providerProfile,
    threadId,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.archiveThread(threadId);
  }

  async unarchiveThread({
    providerProfile,
    threadId,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.unarchiveThread(threadId);
  }

  async resumeThread({
    providerProfile,
    threadId,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
  }): Promise<unknown> {
    const client = await this.ensureClient(providerProfile);
    return client.resumeThread({ threadId });
  }

  async reconnectProfile({
    providerProfile,
  }: {
    providerProfile: ProviderProfile;
  }): Promise<Record<string, unknown>> {
    await this.refreshChatgptAuthIfPossible().catch(() => false);
    const previousClient = this.clients.get(providerProfile.id) ?? null;
    if (previousClient) {
      this.clients.delete(providerProfile.id);
      await previousClient.stop();
    }
    const client = this.clientFactory(providerProfile);
    this.clients.set(providerProfile.id, client);
    this.bindClientAccount(client);
    await client.start();
    return {
      connected: client.isConnected(),
      accountIdentity: this.readAuthState()?.identity ?? null,
    };
  }

  async refreshChatgptAuthIfPossible(): Promise<boolean> {
    const authState = this.readAuthState();
    if (!authState?.tokens.refreshToken || authState.identity?.authMode !== 'chatgpt') {
      return false;
    }
    const refreshed = await this.refreshTokens({
      refreshToken: authState.tokens.refreshToken,
      now: this.now(),
    });
    const tokenIdentity = extractCodexTokenIdentity({
      accessToken: refreshed.accessToken,
      idToken: refreshed.idToken,
      accountId: authState.tokens.accountId,
      authMode: authState.identity.authMode,
    });
    await this.writeAuthFile({
      authPath: authState.authPath,
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      idToken: refreshed.idToken,
      accountId: tokenIdentity.accountId ?? authState.identity.accountId ?? authState.tokens.accountId,
      email: tokenIdentity.email ?? authState.identity.email,
      authMode: authState.identity.authMode,
      now: this.now(),
    });
    return true;
  }

  async resolveVoiceTarget(providerProfile: ProviderProfile, requestedModel: string | null,
    threadId: string): Promise<VoiceTargetResolution> {
    if (!['openai-native', 'codex'].includes(this.kind)) return null;
    const client = await this.ensureClient(providerProfile);
    const connectionSignal = client.connectionSignal;
    const account = this.accountBinding();
    const defaultModel = (providerProfile.config as CodexProviderProfileConfig).defaultModel?.trim() || null;
    const model = resolvePreferredModelFromCatalog({ models: await client.listModels(), requestedModel, defaultModel });
    const token = (requestedModel?.trim() || defaultModel)?.toLowerCase();
    if (!model?.model || !model.inputModalities?.includes('audio') || !model.inputModalities.includes('text')
      || (token && ![model.id, model.model, model.displayName].some(v => v?.trim().toLowerCase() === token))
      || !this.sameAccount(providerProfile, client, account)) return null;
    // A new thread may have no persisted history after an app-server restart.
    // Check metadata only: never resume or rebind a thread to obtain consent.
    const thread = await client.readThread(threadId, false).catch(() => null);
    if (connectionSignal?.aborted || !this.sameAccount(providerProfile, client, account)) return null;
    if (thread?.threadId !== threadId) return 'threadUnavailable';
    return { client, model: model.model, account, connectionSignal };
  }

  accountBinding() {
    const state = this.readAuthState();
    const id = state?.identity;
    return createHash('sha256').update(JSON.stringify([
      id?.authMode, id?.accountId, id?.email,
      !id?.accountId && !id?.email ? state?.raw?.OPENAI_API_KEY ?? state?.tokens?.accessToken : null,
    ])).digest('hex');
  }

  private bindClientAccount(client: object) {
    if (this.clientAccounts.has(client) || !['openai-native', 'codex'].includes(this.kind)) return;
    this.clientAccounts.set(client, this.accountBinding());
  }

  private sameAccount(profile: ProviderProfile, client: object, binding: string) {
    return this.clients.get(profile.id) === client && this.clientAccounts.get(client) === binding
      && this.accountBinding() === binding;
  }

  async startTurn({
    voice,
    providerProfile,
    interactive = false,
    bridgeSession,
    sessionSettings,
    event,
    inputText,
    onProgress = null,
    onTurnStarted = null,
    onApprovalRequest = null,
  }: {
    providerProfile: ProviderProfile;
    voice?: VoiceInput;
    bridgeSession: BridgeSession;
    sessionSettings: SessionSettings | null;
    event: InboundTextEvent;
    inputText: string;
    interactive?: boolean;
    onProgress?: ((progress: ProviderTurnProgress) => Promise<void> | void) | null;
    onTurnStarted?: ((meta: Record<string, unknown>) => Promise<void> | void) | null;
    onApprovalRequest?: ((request: ProviderApprovalRequest) => Promise<void> | void) | null;
  }): Promise<ProviderTurnResult> {
    const client = await this.ensureClient(providerProfile);
    const modelInfo = await this.resolveModelInfo(
      providerProfile,
      client,
      sessionSettings?.model ?? null,
    );
    const effort = this.resolveReasoningEffort(
      providerProfile,
      modelInfo,
      sessionSettings?.reasoningEffort ?? null,
    );
    const turnInput = buildCodexTurnInput(event, inputText);
    if (voice) {
      const verify = async () => {
        const current = await this.resolveVoiceTarget(providerProfile, sessionSettings?.model ?? null, voice.threadId);
        if (!voice.isCurrent() || !current || current === 'threadUnavailable'
          || current.client !== client || current.client !== voice.client
          || current.account !== voice.account || current.model !== voice.model || modelInfo?.model !== voice.model
          || bridgeSession.id !== voice.sessionId || bridgeSession.codexThreadId !== voice.threadId) {
          throw new VoiceTargetChanged('Voice target changed');
        }
      };
      await verify();
      const wav = await voice.read();
      await verify();
      turnInput.push({ type: 'audio', url: 'data:audio/wav;base64,' + wav.toString('base64') });
    }
    const developerInstructions = buildDeveloperInstructions(event, interactive);
    const personality = normalizeCodexPersonality(sessionSettings?.personality ?? null);
    const permissionOverrides = buildCodexPermissionRuntimeOverrides(sessionSettings);
    const result = await client.startTurn({
      threadId: bridgeSession.codexThreadId,
      interactive,
      inputText: turnInput[0]?.type === 'text' ? turnInput[0].text : inputText,
      input: turnInput,
      ...(voice ? { assertInputCurrent: () => {
        // Reviewer confirmation can await RPCs after decoding. Recheck consent
        // on the same connection immediately before handing audio to Codex.
        if (!voice.isCurrent() || !this.sameAccount(providerProfile, client, voice.account)) {
          throw new VoiceTargetChanged('Voice target changed');
        }
      } } : {}),
      cwd: bridgeSession.cwd ?? event.cwd ?? null,
      model: modelInfo?.model ?? null,
      effort,
      serviceTier: normalizeCodexServiceTier(sessionSettings?.serviceTier ?? null),
      personality,
      approvalPolicy: permissionOverrides.approvalPolicy,
      sandboxMode: permissionOverrides.sandboxMode,
      approvalsReviewer: permissionOverrides.approvalsReviewer,
      collaborationMode: normalizeCodexCollaborationMode(sessionSettings?.collaborationMode ?? null),
      developerInstructions,
      onProgress,
      onTurnStarted,
      onApprovalRequest,
    });
    return {
      outputText: result.outputText,
      outputArtifacts: normalizeOutputArtifacts(result),
      outputMedia: normalizeOutputMedia(result),
      outputState: result.outputState ?? 'complete',
      errorMessage: result.errorMessage ?? null,
      previewText: result.previewText ?? '',
      finalSource: result.finalSource ?? 'thread_items',
      status: result.status ?? null,
      turnId: result.turnId ?? null,
      threadId: result.threadId,
      title: result.title ?? bridgeSession.title,
    };
  }

  async startReview({
    providerProfile,
    bridgeSession = null,
    sessionSettings,
    cwd,
    target,
    locale = null,
    onTurnStarted = null,
  }: {
    providerProfile: ProviderProfile;
    bridgeSession?: BridgeSession | null;
    sessionSettings: SessionSettings | null;
    cwd: string;
    target: ProviderReviewTarget;
    locale?: string | null;
    onProgress?: ((progress: ProviderTurnProgress) => Promise<void> | void) | null;
    onTurnStarted?: ((meta: Record<string, unknown>) => Promise<void> | void) | null;
    onApprovalRequest?: ((request: ProviderApprovalRequest) => Promise<void> | void) | null;
  }): Promise<ProviderTurnResult> {
    const requestedModel = sessionSettings?.model ?? null;
    const config = providerProfile.config as CodexProviderProfileConfig;
    const effort = sessionSettings?.reasoningEffort ?? null;
    const model = this.usesAccountModelCatalog()
      ? (await this.resolveModelInfo(providerProfile, await this.ensureClient(providerProfile), requestedModel))?.model ?? null
      : requestedModel?.trim() || config.defaultModel?.trim() || null;
    return this.reviewRunner.start({
      codexCliBin: config.cliBin,
      cwd,
      model,
      effort,
      serviceTier: normalizeCodexServiceTier(sessionSettings?.serviceTier ?? null),
      target,
      locale,
      onTurnStarted: async (meta: { threadId: string; turnId: string }) => {
        if (typeof onTurnStarted === 'function') {
          await onTurnStarted({
            ...meta,
            bridgeSessionId: bridgeSession?.id ?? null,
            providerProfileId: providerProfile.id,
          });
        }
      },
    });
  }

  async interruptTurn({
    providerProfile,
    threadId,
    turnId,
  }: {
    providerProfile: ProviderProfile;
    threadId: string;
    turnId: string;
  }): Promise<void> {
    if (await this.reviewRunner?.interrupt?.(turnId)) {
      return;
    }
    const client = await this.ensureClient(providerProfile);
    return client.interruptTurn({ threadId, turnId });
  }

  async respondToApproval({
    providerProfile,
    request,
    option,
  }: {
    providerProfile: ProviderProfile;
    request: ProviderApprovalRequest;
    option: 1 | 2 | 3;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.respondToApproval({
      requestId: request.requestId,
      option,
    });
  }

  async listModels({
    providerProfile,
  }: {
    providerProfile: ProviderProfile;
  }): Promise<ProviderModelInfo[]> {
    const client = await this.ensureClient(providerProfile);
    return client.listModels();
  }

  async getUsage({ providerProfile }: { providerProfile: ProviderProfile }): Promise<ProviderUsageReport | null> {
    if (!['openai-native', 'codex'].includes(this.kind)) return null;
    const binding = this.accountBinding();
    const client = await this.ensureClient(providerProfile);
    if (!this.sameAccount(providerProfile, client, binding) || !client.readUsage) return null;
    const report = await client.readUsage();
    if (!report || !this.sameAccount(providerProfile, client, binding)) return null;
    // Never combine this client's quota with a different global auth.json.
    const identity = this.readAuthState()?.identity;
    if ((report.accountId && identity?.accountId && report.accountId !== identity.accountId)
      || (report.email && identity?.email && report.email.toLowerCase() !== identity.email.toLowerCase())) return null;
    return {
      provider: report.provider ?? 'codex',
      accountId: report.accountId ?? identity?.accountId ?? null,
      userId: report.userId ?? null,
      email: report.email ?? identity?.email ?? null,
      plan: report.plan ?? identity?.plan ?? null,
      buckets: Array.isArray(report.buckets) ? report.buckets : [],
      credits: report.credits ?? null,
    };
  }

  async getThreadUsage({ providerProfile, threadId }: {
    providerProfile: ProviderProfile; threadId: string;
  }): Promise<ProviderThreadUsage | null> {
    if (!['openai-native', 'codex'].includes(this.kind) || !threadId?.trim()) return null;
    const binding = this.accountBinding();
    const client = await this.ensureClient(providerProfile);
    if (!this.sameAccount(providerProfile, client, binding) || !client.readThreadUsage) return null;
    const usage = await client.readThreadUsage(threadId);
    if (!this.sameAccount(providerProfile, client, binding) || usage?.threadId !== threadId) return null;
    return usage;
  }

  async listSkills({
    providerProfile,
    cwd = null,
    forceReload = false,
  }: {
    providerProfile: ProviderProfile;
    cwd?: string | null;
    forceReload?: boolean;
  }): Promise<ProviderSkillsListResult> {
    const client = await this.ensureClient(providerProfile);
    return client.listSkills({
      cwd,
      forceReload,
    });
  }

  async listPlugins({
    providerProfile,
    cwd = null,
  }: {
    providerProfile: ProviderProfile;
    cwd?: string | null;
  }): Promise<ProviderPluginsListResult> {
    const client = await this.ensureClient(providerProfile);
    return client.listPlugins({ cwd });
  }

  async readPlugin({
    providerProfile,
    pluginName,
    marketplaceName = null,
    marketplacePath = null,
  }: {
    providerProfile: ProviderProfile;
    pluginName: string;
    marketplaceName?: string | null;
    marketplacePath?: string | null;
  }): Promise<ProviderPluginDetail | null> {
    const client = await this.ensureClient(providerProfile);
    return client.readPlugin({
      pluginName,
      marketplaceName,
      marketplacePath,
    });
  }

  async installPlugin({
    providerProfile,
    pluginName,
    marketplaceName = null,
    marketplacePath = null,
  }: {
    providerProfile: ProviderProfile;
    pluginName: string;
    marketplaceName?: string | null;
    marketplacePath?: string | null;
  }): Promise<ProviderPluginInstallResult> {
    const client = await this.ensureClient(providerProfile);
    return client.installPlugin({
      pluginName,
      marketplaceName,
      marketplacePath,
    });
  }

  async uninstallPlugin({
    providerProfile,
    pluginId,
  }: {
    providerProfile: ProviderProfile;
    pluginId: string;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.uninstallPlugin({ pluginId });
  }

  async listApps({
    providerProfile,
  }: {
    providerProfile: ProviderProfile;
  }): Promise<ProviderAppInfo[]> {
    const client = await this.ensureClient(providerProfile);
    return client.listApps();
  }

  async listMcpServerStatuses({
    providerProfile,
  }: {
    providerProfile: ProviderProfile;
  }): Promise<ProviderMcpServerStatus[]> {
    const client = await this.ensureClient(providerProfile);
    return client.listMcpServerStatuses();
  }

  async setAppEnabled({
    providerProfile,
    appId,
    enabled,
  }: {
    providerProfile: ProviderProfile;
    appId: string;
    enabled: boolean;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.setAppEnabled({
      appId,
      enabled,
    });
  }

  async setMcpServerEnabled({
    providerProfile,
    name,
    enabled,
  }: {
    providerProfile: ProviderProfile;
    name: string;
    enabled: boolean;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.setMcpServerEnabled({
      name,
      enabled,
    });
  }

  async startMcpServerOauthLogin({
    providerProfile,
    name,
    scopes = null,
    timeoutSecs = null,
  }: {
    providerProfile: ProviderProfile;
    name: string;
    scopes?: string[] | null;
    timeoutSecs?: number | null;
  }): Promise<ProviderMcpOauthLoginResult> {
    const client = await this.ensureClient(providerProfile);
    return client.startMcpServerOauthLogin({
      name,
      scopes,
      timeoutSecs,
    });
  }

  async reloadMcpServers({
    providerProfile,
  }: {
    providerProfile: ProviderProfile;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.reloadMcpServers();
  }

  async setSkillEnabled({
    providerProfile,
    enabled,
    name = null,
    path = null,
  }: {
    providerProfile: ProviderProfile;
    enabled: boolean;
    name?: string | null;
    path?: string | null;
  }): Promise<void> {
    const client = await this.ensureClient(providerProfile);
    await client.setSkillEnabled({
      enabled,
      name,
      path,
    });
  }

  getClient(profileId: string): any {
    return this.clients.get(profileId) ?? null;
  }

  async stop(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled(clients.map((client) => client?.stop?.()));
  }

  async ensureClient(providerProfile: ProviderProfile): Promise<any> {
    let client = this.clients.get(providerProfile.id) ?? null;
    if (!client) {
      client = this.clientFactory(providerProfile as CodexProviderProfile);
      this.clients.set(providerProfile.id, client);
    }
    this.bindClientAccount(client);
    await client.start();
    return client;
  }

  async resolveModelInfo(
    providerProfile: ProviderProfile,
    client: any,
    requestedModel: string | null,
  ): Promise<ProviderModelInfo | null> {
    const defaultModel = (providerProfile.config as CodexProviderProfileConfig).defaultModel?.trim() || null;
    const explicitModel = requestedModel?.trim() || defaultModel;
    if (explicitModel && !this.usesAccountModelCatalog()) {
      // API-key profiles may address private models outside the public catalog.
      return {
        id: explicitModel,
        model: explicitModel,
        displayName: explicitModel,
        description: '',
        isDefault: false,
        supportedReasoningEfforts: [],
        defaultReasoningEffort: null,
      };
    }
    return resolvePreferredModelFromCatalog({
      models: await client.listModels(),
      requestedModel,
      defaultModel,
    });
  }

  resolveReasoningEffort(
    providerProfile: ProviderProfile,
    modelInfo: ProviderModelInfo | null,
    requestedEffort: string | null,
  ): string | null {
    return resolveReasoningEffortForProvider({
      providerKind: providerProfile.providerKind,
      modelInfo,
      requestedEffort,
    });
  }

  usesAccountModelCatalog(): boolean {
    if (this.kind !== 'openai-native' && this.kind !== 'codex') return false;
    try {
      return this.readAuthState()?.identity?.authMode === 'chatgpt';
    } catch {
      return false;
    }
  }
}

function buildCodexTurnInput(event: InboundTextEvent, inputText: string): CodexTurnInput[] {
  const attachments = Array.isArray(event.attachments) ? event.attachments : [];
  const normalizedInputText = String(inputText ?? '').trim();
  if (attachments.length === 0) {
    return [{
      type: 'text',
      text: normalizedInputText,
      text_elements: [],
    }];
  }

  const textPrompt = shouldReuseAttachmentPrompt(normalizedInputText)
    ? normalizedInputText
    : buildAttachmentPrompt(normalizedInputText, attachments);
  const input: CodexTurnInput[] = [{
    type: 'text',
    text: textPrompt,
    text_elements: [],
  }];
  for (const attachment of attachments) {
    if (attachment.kind !== 'image') {
      continue;
    }
    input.push({
      type: 'localImage',
      path: attachment.localPath,
    });
  }
  return input;
}

function shouldReuseAttachmentPrompt(inputText: string): boolean {
  return /we(chat|ixin) attachments:/iu.test(inputText);
}

function buildAttachmentPrompt(userText: string, attachments: readonly InboundAttachment[]): string {
  const normalizedText = String(userText ?? '').trim();
  const lines: string[] = [];
  if (normalizedText) {
    lines.push(normalizedText, '');
  } else {
    lines.push('User sent Weixin attachments without additional text.', '');
  }
  lines.push('Weixin attachments:');
  attachments.forEach((attachment, index) => {
    lines.push(`${index + 1}. ${describeAttachment(attachment)}`);
    lines.push(`   path: ${attachment.localPath}`);
    if (attachment.fileName) {
      lines.push(`   filename: ${attachment.fileName}`);
    }
    if (attachment.mimeType) {
      lines.push(`   mime: ${attachment.mimeType}`);
    }
    if (typeof attachment.durationSeconds === 'number' && Number.isFinite(attachment.durationSeconds)) {
      lines.push(`   duration_seconds: ${attachment.durationSeconds}`);
    }
    if (attachment.transcriptText) {
      lines.push(`   transcript_hint: ${attachment.transcriptText}`);
    }
    if (attachment.kind === 'image') {
      lines.push('   attached_as: localImage');
    }
  });
  lines.push('', 'Use the local file paths above when you inspect these attachments.');
  return lines.join('\n');
}

function describeAttachment(attachment: InboundAttachment): string {
  switch (attachment.kind) {
    case 'image':
      return 'image';
    case 'voice':
      return 'voice message';
    case 'file':
      return 'file';
    case 'video':
      return 'video';
    default:
      return 'attachment';
  }
}

function buildDeveloperInstructions(event: InboundTextEvent, interactive: boolean): string {
  const retryContext = resolveRetryContext(event);
  const developerPromptContext = resolveDeveloperPromptContext(event);
  const turnModeInstructions = buildTurnModeDeveloperInstructions(
    developerPromptContext,
    retryContext,
  );
  const parts: string[] = [
    bridgeRuntimeInstructions(interactive),
    turnModeInstructions,
  ];
  const artifactContext = resolveTurnArtifactContext(event);
  const artifactInstructions = buildTurnArtifactDeveloperInstructions(artifactContext);
  if (artifactInstructions) {
    parts.push(artifactInstructions);
  }
  const retryInstructions = buildRetryDeveloperInstructions(retryContext);
  if (retryInstructions) {
    parts.push(retryInstructions);
  }
  const explicitPluginInstructions = buildExplicitPluginDeveloperInstructions(resolveExplicitPluginTargets(event));
  if (explicitPluginInstructions) {
    parts.push(explicitPluginInstructions);
  }
  return parts.filter(Boolean).join('\n\n');
}

function bridgeRuntimeInstructions(interactive: boolean) {
  return [
    'CodexBridge runtime constraints:',
    interactive
      ? '- When request_user_input is available, the user can answer short, non-sensitive questions via WeChat. Never ask for credentials in chat. Answers cannot authorize operations.'
      : '- This turn is running inside a non-interactive chat bridge.',
    '- The user cannot complete modal connector/plugin install prompts from here.',
    '- CodexBridge owns thread/session lifecycle, slash-command state transitions, and final platform delivery for this turn.',
    '- Do not call tool_suggest or any interactive install/enable suggestion flow.',
    '- If a requested app, connector, MCP server, or auth scope is missing, say that briefly in the final answer and continue only with available local context.',
  ].join('\n');
}

function normalizeCodexPersonality(value: unknown): 'friendly' | 'pragmatic' | 'none' | null {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (normalized === 'friendly' || normalized === 'pragmatic' || normalized === 'none') {
    return normalized;
  }
  return null;
}

function resolveTurnArtifactContext(event: InboundTextEvent): TurnArtifactContext | null {
  const metadata = event?.metadata;
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }
  const codexbridge = (metadata as Record<string, unknown>).codexbridge;
  if (!codexbridge || typeof codexbridge !== 'object') {
    return null;
  }
  const context = (codexbridge as Record<string, unknown>).turnArtifactContext;
  if (!context || typeof context !== 'object') {
    return null;
  }
  return context as TurnArtifactContext;
}

function resolveDeveloperPromptContext(event: InboundTextEvent): DeveloperPromptContext | null {
  const metadata = event?.metadata;
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }
  const codexbridge = (metadata as Record<string, unknown>).codexbridge;
  if (!codexbridge || typeof codexbridge !== 'object') {
    return null;
  }
  const context = (codexbridge as Record<string, unknown>).developerPromptContext;
  if (!context || typeof context !== 'object') {
    return null;
  }
  const raw = context as Record<string, unknown>;
  const mode = normalizeDeveloperPromptMode(raw.mode);
  if (!mode) {
    return null;
  }
  return {
    mode,
    title: normalizeDeveloperPromptContextValue(raw.title),
    source: normalizeDeveloperPromptContextValue(raw.source),
    command: normalizeDeveloperPromptContextValue(raw.command),
    subcommand: normalizeDeveloperPromptContextValue(raw.subcommand),
    operation: normalizeDeveloperPromptContextValue(raw.operation),
  };
}

function resolveRetryContext(event: InboundTextEvent): Record<string, unknown> | null {
  const metadata = event?.metadata;
  if (!metadata || typeof metadata !== 'object') {
    return null;
  }
  const codexbridge = (metadata as Record<string, unknown>).codexbridge;
  if (!codexbridge || typeof codexbridge !== 'object') {
    return null;
  }
  const context = (codexbridge as Record<string, unknown>).retryContext;
  if (!context || typeof context !== 'object') {
    return null;
  }
  return context as Record<string, unknown>;
}

function resolveExplicitPluginTargets(event: InboundTextEvent): Record<string, unknown>[] {
  const metadata = event?.metadata;
  if (!metadata || typeof metadata !== 'object') {
    return [];
  }
  const codexbridge = (metadata as Record<string, unknown>).codexbridge;
  if (!codexbridge || typeof codexbridge !== 'object') {
    return [];
  }
  const targets = (codexbridge as Record<string, unknown>).explicitPluginTargets;
  if (Array.isArray(targets)) {
    return targets.filter((entry) => entry && typeof entry === 'object') as Record<string, unknown>[];
  }
  const target = (codexbridge as Record<string, unknown>).explicitPluginTarget;
  if (!target || typeof target !== 'object') {
    return [];
  }
  return [target as Record<string, unknown>];
}

function normalizeDeveloperPromptMode(value: unknown): DeveloperPromptMode | null {
  const normalized = normalizeDeveloperPromptContextValue(value);
  if (
    normalized === 'standard'
    || normalized === 'retry-recovery'
    || normalized === 'command-skill-parser'
    || normalized === 'review-result-localizer'
    || normalized === 'agent-result-verifier'
  ) {
    return normalized;
  }
  return null;
}

function normalizeDeveloperPromptContextValue(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized || null;
}

function buildTurnModeDeveloperInstructions(
  context: DeveloperPromptContext | null,
  retryContext: Record<string, unknown> | null,
): string {
  const effectiveMode = context?.mode ?? (retryContext ? 'retry-recovery' : 'standard');
  const lines = ['CodexBridge turn mode:'];
  switch (effectiveMode) {
    case 'retry-recovery':
      lines.push('Retry recovery turn.');
      lines.push('- This request is being retried on the same Codex thread after a manual stop.');
      lines.push('- Reuse existing thread context when it helps, but answer the current request completely and directly.');
      lines.push('- Treat the retry metadata below as context, not as a reason to skip a fresh answer.');
      break;
    case 'command-skill-parser':
      lines.push('Command-skill parser.');
      lines.push('- This is an internal parsing turn. Return only the structured result requested by the prompt or skill contract.');
      lines.push('- Do not execute the requested action, persist state, fabricate confirmations, or continue as a normal user-facing conversation.');
      if (context?.command) {
        lines.push(`- Command context: /${context.command}${context.subcommand ? ` ${context.subcommand}` : ''}`);
      }
      if (context?.operation) {
        lines.push(`- Bridge operation: ${context.operation}`);
      }
      break;
    case 'review-result-localizer':
      lines.push('Review result localizer.');
      lines.push('- This is an internal localization turn. Preserve findings, severity labels, ordering, and code references exactly while localizing the text.');
      lines.push('- Do not add, remove, soften, or invent findings, caveats, or recommendations unless the prompt explicitly asks.');
      break;
    case 'agent-result-verifier':
      lines.push('Agent result verifier.');
      lines.push('- This is an internal verification turn. Judge whether the provided result satisfies the job and return only the requested verification schema.');
      lines.push('- Do not start new work, modify files, or produce a normal user-facing assistant reply.');
      break;
    case 'standard':
    default:
      lines.push('Standard bridge turn.');
      lines.push('- Produce the normal user-visible result for this turn unless another protocol block below makes this an internal parsing or localization task.');
      lines.push('- Follow any attachment, retry, or plugin targeting protocol below only when its stated conditions apply.');
      break;
  }
  if (context?.title && effectiveMode !== 'command-skill-parser') {
    lines.push(`- Internal task title: ${context.title}`);
  }
  return lines.join('\n');
}

function buildRetryDeveloperInstructions(retryContext: Record<string, unknown> | null): string {
  if (!retryContext) {
    return '';
  }
  const stoppedAt = typeof retryContext.stoppedAt === 'number'
    ? new Date(retryContext.stoppedAt).toISOString()
    : null;
  const threadId = typeof retryContext.threadId === 'string' && retryContext.threadId.trim()
    ? retryContext.threadId.trim()
    : null;
  const interruptedTurnIds = Array.isArray(retryContext.interruptedTurnIds)
    ? retryContext.interruptedTurnIds
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter(Boolean)
    : [];
  const pendingApprovalCount = typeof retryContext.pendingApprovalCount === 'number'
    ? retryContext.pendingApprovalCount
    : 0;
  const interruptErrors = Array.isArray(retryContext.interruptErrors)
    ? retryContext.interruptErrors
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter(Boolean)
    : [];
  const lines = [
    'Retry context from CodexBridge:',
    '- This request is being retried on the same Codex thread after the previous attempt was manually stopped.',
  ];
  if (threadId) {
    lines.push(`- Thread id: ${threadId}`);
  }
  if (stoppedAt) {
    lines.push(`- Stop requested at: ${stoppedAt}`);
  }
  if (interruptedTurnIds.length > 0) {
    lines.push(`- Interrupted turn ids: ${interruptedTurnIds.join(', ')}`);
  }
  if (pendingApprovalCount > 0) {
    lines.push(`- Pending approval requests discarded during stop: ${pendingApprovalCount}`);
  }
  if (interruptErrors.length > 0) {
    lines.push(`- Interrupt errors observed: ${interruptErrors.join(' | ')}`);
  }
  lines.push('- Continue from the existing thread context when it helps, but answer the user request fully from scratch if needed.');
  return lines.join('\n');
}

function buildExplicitPluginDeveloperInstructions(targets: Record<string, unknown>[]): string {
  if (!Array.isArray(targets) || targets.length === 0) {
    return '';
  }
  const normalizedTargets = targets
    .map((target) => {
      const pluginId = typeof target.pluginId === 'string' ? target.pluginId.trim() : '';
      const pluginName = typeof target.pluginName === 'string' ? target.pluginName.trim() : '';
      const pluginDisplayName = typeof target.pluginDisplayName === 'string' ? target.pluginDisplayName.trim() : '';
      const alias = typeof target.alias === 'string' ? target.alias.trim() : '';
      const syntax = typeof target.syntax === 'string' ? target.syntax.trim() : '';
      const pluginLabel = pluginDisplayName || pluginName || pluginId;
      if (!pluginLabel) {
        return null;
      }
      return {
        pluginId,
        pluginLabel,
        alias,
        syntax,
      };
    })
    .filter(Boolean) as Array<{
      pluginId: string;
      pluginLabel: string;
      alias: string;
      syntax: string;
    }>;
  if (normalizedTargets.length === 0) {
    return '';
  }
  const lines = [
    'CodexBridge plugin targeting hints:',
    '- The user explicitly requested this turn to prefer the following plugins, in this order:',
  ];
  normalizedTargets.forEach((target, index) => {
    const details = [
      target.pluginId ? `id=${target.pluginId}` : '',
      target.alias ? `alias=${target.alias}` : '',
      target.syntax ? `syntax=${target.syntax}` : '',
    ].filter(Boolean).join(', ');
    lines.push(`${index + 1}. ${target.pluginLabel}${details ? ` (${details})` : ''}`);
  });
  lines.push('- Use one or more of these plugins when they are relevant to the requested workflow.');
  lines.push('- If the request describes multiple steps, map each step to the most relevant plugin instead of forcing everything through one plugin.');
  lines.push('- If auth, installation, or access is missing, explain that constraint briefly and continue with the best fallback only if appropriate.');
  return lines.join('\n');
}

function normalizeOutputArtifacts(result: ProviderTurnResult) {
  const direct = Array.isArray(result?.outputArtifacts) ? result.outputArtifacts : [];
  if (direct.length > 0) {
    return direct.map((artifact) => ({
      ...artifact,
      source: artifact.source ?? 'provider_native',
      turnId: artifact.turnId ?? result?.turnId ?? null,
    }));
  }
  return normalizeOutputMedia(result);
}

function normalizeOutputMedia(result: ProviderTurnResult) {
  const direct = Array.isArray(result?.outputArtifacts) ? result.outputArtifacts : [];
  if (direct.length > 0) {
    return direct
      .filter((artifact) => artifact?.kind === 'image')
      .map((artifact) => ({
        kind: 'image' as const,
        path: artifact.path,
        caption: artifact.caption ?? null,
      }));
  }
  return Array.isArray(result?.outputMedia) ? result.outputMedia : [];
}

function isSessionSettingsLike(value: unknown): value is SessionSettings {
  return typeof value === 'object' && value !== null;
}

function normalizeCodexServiceTier(value: string | null | undefined): string | null {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!normalized) {
    return null;
  }
  if (normalized === 'priority') {
    return 'fast';
  }
  if (normalized === 'default') {
    return 'flex';
  }
  return normalized;
}

function normalizeCodexCollaborationMode(value: string | null | undefined): 'default' | 'plan' {
  return String(value ?? '').trim().toLowerCase() === 'plan' ? 'plan' : 'default';
}
