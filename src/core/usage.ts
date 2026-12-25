import type { ProviderThreadUsage, ProviderUsageReport } from '../types/provider.js';

type Say = (zh: string, en: string) => string;
const valid = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

export function selectUsageWindows(report: ProviderUsageReport) {
  // A provider can send only a weekly limit or return model-specific buckets
  // first. Never assign a duration based on an array index.
  const buckets = Array.isArray(report?.buckets) ? report.buckets : [];
  const bucket = buckets.find(b => /^codex$/i.test(b?.name))
    ?? buckets.find(b => Array.isArray(b?.windows) && b.windows.length);
  const windows = Array.isArray(bucket?.windows) ? bucket.windows : [];
  const find = (seconds: number) => windows.find(w => w?.windowSeconds === seconds
    && typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) && w.usedPercent >= 0);
  return [find(18000), find(604800)];
}

// Formatting as decimal digits avoids rounding a one-micro-unit charge to zero.
function micros(amount: number) {
  const digits = String(amount).padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0+$/, '');
  return digits.slice(0, -6) + (fraction ? '.' + fraction : '');
}

export function renderThreadUsage(usage: ProviderThreadUsage | null, say: Say) {
  const lines: string[] = [];
  if (valid(usage?.totalTokens)) {
    const live = usage.tokenSource === 'notification';
    lines.push((live ? say('线程累计（本地上报）', 'Thread total (local report)')
      : say('线程累计（计量分组）', 'Thread total (usage groups)')) + ' · ' + usage.totalTokens + ' tokens');
  }
  const values: string[] = [];
  if (valid(usage?.estimatedUsageCreditsMicros)) values.push(micros(usage.estimatedUsageCreditsMicros) + ' credits');
  if (valid(usage?.estimatedUsageUsdMicros)) values.push('USD ' + micros(usage.estimatedUsageUsdMicros));
  lines.push(say('线程费用估算', 'Thread cost estimate') + ' · ' +
    (values.length ? values.join(' / ') : say('未提供', 'unavailable')));
  if (valid(usage?.nativeUsageUsdMicros)) {
    lines.push(say('线程原生美元用量（单独统计）', 'Native USD usage (separate)') + ' · USD ' + micros(usage.nativeUsageUsdMicros));
  }
  return lines;
}

export async function readOptional<T>(request: () => Promise<T>): Promise<T | null> {
  try { return await request(); } catch { return null; }
}
