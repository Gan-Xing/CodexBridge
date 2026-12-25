import { inboundJournalKey, type WeixinDeliveryJournal } from './delivery_journal.js';
import type { InboundTextEvent } from '../../types/platform.js';
import { parseBridgeCommand } from '../../core/command_parser.js';

interface CompletionLike {
  then?: (onfulfilled?: (value: unknown) => unknown, onrejected?: (reason: unknown) => unknown) => unknown;
}

interface EventOutcome {
  completion?: CompletionLike | null;
  afterCommit?: (() => Promise<void> | void) | null;
}

interface WeixinPollerPlugin {
  openDeliveryJournal?: () => WeixinDeliveryJournal;
  resumePendingNotifications?: (scope?: string) => Promise<void>;
  resumePendingReplies?: () => Promise<void>;
  loadSyncCursor?: () => string | null;
  pollOnce(params: { syncCursor: string | null }): Promise<{ syncCursor?: string | null; events?: unknown[] }>;
  commitSyncCursor?: (syncCursor: string | null | undefined) => Promise<void>;
}

interface WeixinPollerOptions {
  plugin: WeixinPollerPlugin;
  onEvent?: (event: unknown) => Promise<EventOutcome | void> | EventOutcome | void;
  onError?: (error: unknown) => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
}

export class WeixinPoller {
  constructor({
    plugin,
    onEvent = async () => {},
    onError = async () => {},
    sleep = defaultSleep,
  }: WeixinPollerOptions) {
    this.plugin = plugin;
    this.onEvent = onEvent;
    this.onError = onError;
    this.sleep = sleep;
    this.running = false;
    this.nextSyncCursor = null;
  }

  plugin: WeixinPollerPlugin;
  onEvent: (event: unknown) => Promise<EventOutcome | void> | EventOutcome | void;
  onError: (error: unknown) => Promise<void> | void;
  sleep: (ms: number) => Promise<void>;
  running: boolean;
  nextSyncCursor: string | null;
  journal?: WeixinDeliveryJournal;

  private timer?: ReturnType<typeof setInterval>;
  private notifications?: Promise<void>;

  private tickNotifications() {
    if (!this.running || this.notifications || !this.plugin.resumePendingNotifications) return;
    this.notifications = this.plugin.resumePendingNotifications().catch(this.onError)
      .finally(() => { this.notifications = undefined; });
  }

  async start() {
    this.running = true;
    this.nextSyncCursor = this.plugin.loadSyncCursor?.() ?? null;
    this.journal = this.plugin.openDeliveryJournal?.();
    this.journal?.recover();
    if (this.plugin.resumePendingNotifications) {
      this.timer = setInterval(() => this.tickNotifications(), 2000);
      this.timer.unref();
      this.tickNotifications();
    }
    let initial = Boolean(this.journal);
    const background = new Set<Promise<void>>();
    let recovery: Promise<void> | null = null;
    while (this.running) {
      try {
        const result = initial
          ? { events: [], syncCursor: this.nextSyncCursor }
          : await this.plugin.pollOnce({ syncCursor: this.nextSyncCursor });
        initial = false;
        const events = collapseRestartEvents(result?.events ?? []);
        const refreshed = this.journal?.receive(events as InboundTextEvent[], this.nextSyncCursor);
        for (const scope of refreshed ?? []) await this.plugin.resumePendingNotifications?.(scope);
        const cursor = result?.syncCursor ?? this.nextSyncCursor;
        if (this.journal) {
          await this.plugin.commitSyncCursor?.(cursor);
          this.nextSyncCursor = cursor;
        }
        const outcome = await this.dispatchEvents(this.journal?.received() ?? events);
        const task = outcome.completion.catch(this.onError);
        background.add(task);
        void task.finally(() => background.delete(task));
        if (!this.journal) {
          await this.plugin.commitSyncCursor?.(cursor);
          this.nextSyncCursor = cursor;
        }
        for (const action of outcome.afterCommitActions) await action();
        if (!recovery && this.plugin.resumePendingReplies) {
          recovery = this.plugin.resumePendingReplies().catch(this.onError).finally(() => { recovery = null; });
        }
      } catch (error) {
        await this.onError(error);
        await this.sleep(2000);
      }
    }
    await Promise.allSettled(background);
    await recovery;
    await this.notifications;
  }

  stop() {
    clearInterval(this.timer);
    this.running = false;
  }

  async dispatchEvents(events: unknown[]) {
    const completions: Promise<void>[] = [];
    const afterCommitActions: Array<() => Promise<void> | void> = [];
    for (const event of events) {
      const key = this.journal && inboundJournalKey(event as InboundTextEvent);
      if (key && !this.journal.begin(key)) continue;
      const finish = (interrupted = false) => {
        if (key) this.journal.finish(key, interrupted);
      };
      try {
        const outcome = await this.onEvent(event);
        const completion = extractCompletionPromise(outcome);
        const action = extractAfterCommitAction(outcome);
        if (completion) {
          completions.push(completion.then(() => { if (!action) finish(); }, error => {
            finish(true);
            return this.onError(error);
          }));
        }
        if (action) {
          afterCommitActions.push(async () => {
            if (completion) await completion;
            try { await action(); finish(); } catch (error) { finish(true); throw error; }
          });
        } else if (!completion) {
          finish();
        }
      } catch (error) {
        if (!key) throw error;
        finish(true);
        await this.onError(error);
      }
    }
    return {
      completion: completions.length === 0 ? Promise.resolve() : Promise.all(completions).then(() => {}),
      afterCommitActions,
    };
  }
}

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extractCompletionPromise(outcome: EventOutcome | void): Promise<void> | null {
  if (!outcome) {
    return null;
  }
  const completion = outcome.completion;
  if (!completion || typeof completion.then !== 'function') {
    return null;
  }
  return Promise.resolve(completion).then(() => {});
}

function extractAfterCommitAction(outcome: EventOutcome | void): (() => Promise<void> | void) | null {
  if (!outcome || typeof outcome.afterCommit !== 'function') {
    return null;
  }
  return outcome.afterCommit;
}

function collapseRestartEvents(events: unknown[]) {
  const latestRestartIndexByScope = new Map<string, number>();
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index] as any;
    const scopeId = typeof event?.externalScopeId === 'string' ? event.externalScopeId : '';
    const command = parseBridgeCommand(String(event?.text ?? ''));
    if (!scopeId || command?.name !== 'restart' || command.helpRequested) {
      continue;
    }
    const previousIndex = latestRestartIndexByScope.get(scopeId);
    if (previousIndex === undefined) {
      latestRestartIndexByScope.set(scopeId, index);
      continue;
    }
    const previousEvent = events[previousIndex] as any;
    const previousMessageId = parseMessageId(previousEvent?.metadata?.weixin?.messageId);
    const currentMessageId = parseMessageId(event?.metadata?.weixin?.messageId);
    if (currentMessageId !== null && previousMessageId !== null) {
      if (currentMessageId >= previousMessageId) {
        latestRestartIndexByScope.set(scopeId, index);
      }
      continue;
    }
    latestRestartIndexByScope.set(scopeId, index);
  }

  return events.filter((event, index) => {
    const anyEvent = event as any;
    const scopeId = typeof anyEvent?.externalScopeId === 'string' ? anyEvent.externalScopeId : '';
    const command = parseBridgeCommand(String(anyEvent?.text ?? ''));
    if (!scopeId || command?.name !== 'restart' || command.helpRequested) {
      return true;
    }
    return latestRestartIndexByScope.get(scopeId) === index;
  });
}

function parseMessageId(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.trim() === '') {
    return null;
  }
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}
