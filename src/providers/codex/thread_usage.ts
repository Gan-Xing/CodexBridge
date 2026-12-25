import type { ProviderThreadUsage } from '../../types/provider.js';

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function groupTotal(groups: unknown): number | undefined {
  if (!Array.isArray(groups) || !groups.length) return;
  let total = 0;
  for (const group of groups) {
    if (!count(group?.totalTokens)) return;
    total += group.totalTokens;
    if (!count(total)) return;
  }
  return total;
}

// Keep only app-server totals, never prompts, model output or account summaries.
// A notification is cumulative. Repeated snapshots must not be added together.
export class ThreadUsageMeter {
  private readonly tokens = new Map<string, number>();
  private revision = 0;

  get generation() { return this.revision; }

  clear() {
    this.tokens.clear();
    this.revision++;
  }

  observe(method: string, params: any) {
    if (method === 'account/updated') return this.clear();
    const id = params?.threadId;
    if (typeof id !== 'string' || !id.trim()) return;
    if (method === 'thread/closed' || method === 'thread/archived') {
      this.tokens.delete(id);
      return;
    }
    if (method !== 'thread/tokenUsage/updated') return;
    this.tokens.delete(id);
    const total = params.tokenUsage?.total?.totalTokens;
    if (count(total)) {
      if (this.tokens.size >= 256) this.tokens.delete(this.tokens.keys().next().value);
      this.tokens.set(id, total);
    }
  }

  async read(threadId: string, request: () => Promise<any>): Promise<ProviderThreadUsage | null> {
    if (!threadId?.trim()) return null;
    const revision = this.revision;
    const result = await request().catch(() => null);
    if (revision !== this.revision) return null;
    const raw = result?.threadUsage;
    if (raw != null && raw.threadId !== threadId) return null;
    const usage: ProviderThreadUsage = { threadId };
    const grouped = groupTotal(raw?.groups);
    const total = grouped ?? this.tokens.get(threadId);
    if (count(total)) {
      usage.totalTokens = total;
      usage.tokenSource = grouped == null ? 'notification' : 'groups';
    }
    for (const field of ['estimatedUsageCreditsMicros', 'estimatedUsageUsdMicros', 'nativeUsageUsdMicros'] as const) {
      if (count(raw?.[field])) usage[field] = raw[field];
    }
    return Object.keys(usage).length > 1 ? usage : null;
  }
}
