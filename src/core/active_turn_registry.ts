import { formatPlatformScopeKey } from './contracts.js';
import { createI18n, type Translator } from '../i18n/index.js';
import type { BridgeSession, PlatformScopeRef, TurnArtifactDeliveryState } from '../types/core.js';
import type { ProviderApprovalRequest, ProviderTurnControl } from '../types/provider.js';

interface ActiveTurnRecord {
  scopeRef: PlatformScopeRef;
  bridgeSessionId: string | null;
  providerProfileId: string | null;
  threadId: string | null;
  turnId: string | null;
  interruptRequested: boolean;
  interruptDispatched: boolean;
  pendingApprovals: ProviderApprovalRequest[];
  artifactDelivery: TurnArtifactDeliveryState | null;
  createdAt: number;
  updatedAt: number;
}

interface BeginScopeTurnOptions {
  bridgeSessionId?: string | null;
  providerProfileId?: string | null;
  threadId?: string | null;
  turnId?: string | null;
}

interface ActiveTurnRegistryOptions {
  now?: () => number;
  locale?: string | null;
}

export class ActiveTurnRegistry {
  private readonly now: () => number;

  private readonly scopeTurns: Map<string, ActiveTurnRecord>;

  // Keep the live connection and in-turn messages out of snapshots and logs.
  private readonly bindings = new WeakMap<ActiveTurnRecord, {
    accountId: string; sessionId: string; providerId: string; control: ProviderTurnControl; seen: Set<string>;
  }>();

  private readonly i18n: Translator;

  constructor({ now = () => Date.now(), locale = null }: ActiveTurnRegistryOptions = {}) {
    this.now = now;
    this.scopeTurns = new Map();
    this.i18n = createI18n(locale);
  }

  resolveScopeTurn(scopeRef: PlatformScopeRef): ActiveTurnRecord | null {
    return this.scopeTurns.get(buildScopeKey(scopeRef)) ?? null;
  }

  listActiveTurns(): ActiveTurnRecord[] {
    return [...this.scopeTurns.values()];
  }

  bindControl(record: ActiveTurnRecord, accountId: string, control: ProviderTurnControl) {
    if (this.resolveScopeTurn(record.scopeRef) !== record || !record.bridgeSessionId || !record.providerProfileId
      || record.threadId !== control.threadId || record.turnId !== control.turnId) return;
    this.bindings.set(record, {
      accountId, sessionId: record.bridgeSessionId, providerId: record.providerProfileId, control, seen: new Set(),
    });
    control.onApprovalResolved(requestId => {
      if (this.resolveScopeTurn(record.scopeRef) !== record || this.bindings.get(record)?.control !== control
        || record.turnId !== control.turnId || record.threadId !== control.threadId) return;
      this.clearPendingApproval(record.scopeRef, requestId);
    });
  }

  resolveControl(scope: PlatformScopeRef, accountId: string, session: BridgeSession | null) {
    const record = this.resolveScopeTurn(scope);
    if (!session || !record || record.interruptRequested || record.interruptDispatched) return null;
    const binding = this.bindings.get(record);
    if (!binding || binding.accountId !== accountId || binding.sessionId !== session.id
      || record.bridgeSessionId !== session.id || binding.providerId !== session.providerProfileId
      || record.providerProfileId !== session.providerProfileId || record.threadId !== session.codexThreadId
      || record.threadId !== binding.control.threadId || record.turnId !== binding.control.turnId
      || !binding.control.isLive()) return null;
    return binding;
  }

  hasAnyActiveTurn(): boolean {
    return this.scopeTurns.size > 0;
  }

  hasLiveControl(record: ActiveTurnRecord): boolean {
    const control = this.bindings.get(record)?.control;
    return Boolean(control?.isLive() && record.threadId === control.threadId && record.turnId === control.turnId);
  }

  beginScopeTurn(scopeRef: PlatformScopeRef, initial: BeginScopeTurnOptions = {}): ActiveTurnRecord {
    const scopeKey = buildScopeKey(scopeRef);
    if (this.scopeTurns.has(scopeKey)) {
      throw new Error(this.i18n.t('service.activeTurn.alreadyExists', { scope: scopeKey }));
    }
    const now = this.now();
    const record: ActiveTurnRecord = {
      scopeRef: {
        platform: scopeRef.platform,
        externalScopeId: scopeRef.externalScopeId,
      },
      bridgeSessionId: initial.bridgeSessionId ?? null,
      providerProfileId: initial.providerProfileId ?? null,
      threadId: initial.threadId ?? null,
      turnId: initial.turnId ?? null,
      interruptRequested: false,
      interruptDispatched: false,
      pendingApprovals: [],
      artifactDelivery: null,
      createdAt: now,
      updatedAt: now,
    };
    this.scopeTurns.set(scopeKey, record);
    return record;
  }

  updateScopeTurn(
    scopeRef: PlatformScopeRef,
    updates: Partial<ActiveTurnRecord> = {},
  ): ActiveTurnRecord | null {
    const record = this.resolveScopeTurn(scopeRef);
    if (!record) {
      return null;
    }
    Object.assign(record, updates, {
      updatedAt: this.now(),
    });
    return record;
  }

  requestInterrupt(scopeRef: PlatformScopeRef): ActiveTurnRecord | null {
    const active = this.resolveScopeTurn(scopeRef);
    if (active) this.bindings.get(active)?.control.close();
    return this.updateScopeTurn(scopeRef, {
      interruptRequested: true,
    });
  }

  noteInterruptDispatched(scopeRef: PlatformScopeRef, value = true): ActiveTurnRecord | null {
    return this.updateScopeTurn(scopeRef, {
      interruptDispatched: value,
    });
  }

  addPendingApproval(scopeRef: PlatformScopeRef, request: ProviderApprovalRequest): ActiveTurnRecord | null {
    const record = this.resolveScopeTurn(scopeRef);
    if (!record) {
      return null;
    }
    const next = record.pendingApprovals.filter((entry) => entry.requestId !== request.requestId);
    next.push(request);
    return this.updateScopeTurn(scopeRef, {
      pendingApprovals: next,
    });
  }

  clearPendingApproval(scopeRef: PlatformScopeRef, requestId: string): ActiveTurnRecord | null {
    const record = this.resolveScopeTurn(scopeRef);
    if (!record) {
      return null;
    }
    return this.updateScopeTurn(scopeRef, {
      pendingApprovals: record.pendingApprovals.filter((entry) => entry.requestId !== requestId),
    });
  }

  clearPendingApprovals(scopeRef: PlatformScopeRef): ActiveTurnRecord | null {
    return this.updateScopeTurn(scopeRef, {
      pendingApprovals: [],
    });
  }

  endScopeTurn(scopeRef: PlatformScopeRef): ActiveTurnRecord | null {
    const scopeKey = buildScopeKey(scopeRef);
    const record = this.scopeTurns.get(scopeKey) ?? null;
    if (record) this.bindings.get(record)?.control.close();
    this.scopeTurns.delete(scopeKey);
    return record;
  }
}

function buildScopeKey(scopeRef: PlatformScopeRef): string {
  return formatPlatformScopeKey(scopeRef.platform, scopeRef.externalScopeId);
}
