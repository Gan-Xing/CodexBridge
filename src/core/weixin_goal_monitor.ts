import { createHash } from 'node:crypto';
import { createI18n } from '../i18n/index.js';
import type { GoalWatch, WeixinDeliveryJournal } from '../platforms/weixin/delivery_journal.js';
import type { ProviderThreadGoal } from '../types/provider.js';
import { goalStateKey } from './thread_goals.js';

type Source = {
  account: () => string | undefined;
  changing?: () => boolean;
  read: () => Promise<ProviderThreadGoal | null>;
};

function accountStamp(account: string | undefined) {
  return createHash('sha256').update(account ?? '').digest('hex');
}

function signature(account: string | undefined, goal: ProviderThreadGoal) {
  // Omit status, budget and consumption, which can change during a run.
  return accountStamp(account) + '.' + createHash('sha256').update(JSON.stringify([
    goal.threadId, goal.createdAt, goal.objective,
  ])).digest('hex');
}

// The native app-server owns execution. Recovery observes saved goals only.
// It never loads a thread, sends a prompt or repeats a goal mutation.
export class WeixinGoalMonitor {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;

  constructor(
    readonly journal: WeixinDeliveryJournal,
    private readonly resolve: (watch: GoalWatch) => Source | null,
  ) {}

  watch(profile: string, goal: ProviderThreadGoal, account: string | undefined, scope: string, locale: string) {
    this.journal.watchGoal({
      profile, thread: goal.threadId, scope, locale, signature: signature(account, goal),
    });
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.check(); }, 10_000);
    this.timer.unref();
    void this.check();
  }

  async close() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.pending;
  }

  check(): Promise<void> {
    return this.pending ??= this.sweep().catch(() => {
      // A busy journal will be retried on the next tick.
    }).finally(() => { this.pending = undefined; });
  }

  private async sweep() {
    for (const watch of this.journal.goalWatches()) {
      try {
        const source = this.resolve(watch);
        if (!source) {
          this.journal.settleGoal(watch);
          continue;
        }
        if (source.changing?.()) continue;
        const account = source.account();
        if (!watch.signature.startsWith(accountStamp(account) + '.')) {
          this.journal.settleGoal(watch);
          continue;
        }
        const goal = await source.read();
        if (source.changing?.()) continue;
        if (!goal || account !== source.account() || watch.signature !== signature(account, goal)) {
          this.journal.settleGoal(watch);
          continue;
        }
        const state = goalStateKey(goal.status);
        if (state === 'stateUnknown' || (state === 'stateActive' && goal.loaded !== false)) continue;
        const i18n = createI18n(watch.locale);
        const status = i18n.t('coordinator.goal.' + (state === 'stateActive' ? 'unloaded' : state));
        const title = i18n.locale === 'en' ? 'Local goal' : '本地目标';
        this.journal.settleGoal(watch, title + ' · ' + watch.thread.slice(-8) + '\n' + status);
      } catch {
        // Keep the subscription on transient RPC errors. No user data in logs.
      }
    }
  }
}
