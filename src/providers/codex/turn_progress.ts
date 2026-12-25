import type { ProviderTurnSnapshot } from '../../types/provider.js';
import { looksSensitive } from './user_input.js';

function brief(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim() || looksSensitive(value)) return;
  const line = value.replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim();
  if (!line || /(?:https?:\/\/\S+[?@]|-----BEGIN |^diff --|^@@ |^\x60{3})/i.test(line)) return;
  const chars = Array.from(line.slice(0, 250));
  return chars.length > 120 ? chars.slice(0, 119).join('') + '…' : line;
}

// Each notification replaces the entire turn diff. Keep a count only, including
// renames and binary files without hunks. Omit unrecognised formats.
export function changedFileCount(diff: unknown): number | undefined {
  if (typeof diff !== 'string' || diff.length > 8 * 1024 * 1024) return;
  if (!diff.trim()) return 0;
  const files = new Set<string>();
  for (const match of diff.matchAll(/^diff --(?:git|cc|combined) (.+)$/gm)) files.add(match[1]);
  if (files.size) return files.size;

  // Some removed/added lines resemble a file header. Consume the hunk's
  // declared line counts before accepting another pair of unified headers.
  let oldLines = 0;
  let newLines = 0;
  let from: string | undefined;
  for (const [line] of diff.matchAll(/[^\r\n]+/g)) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLines = Number(hunk[1] ?? 1);
      newLines = Number(hunk[2] ?? 1);
    } else if (oldLines || newLines) {
      if (line[0] === ' ' || line[0] === '-') oldLines--;
      if (line[0] === ' ' || line[0] === '+') newLines--;
      if (oldLines < 0 || newLines < 0) return;
    } else if (line.startsWith('--- ')) {
      from = line.slice(4).split('\t', 1)[0];
    } else if (from && line.startsWith('+++ ')) {
      const to = line.slice(4).split('\t', 1)[0];
      if (to) files.add(to === '/dev/null' ? from : to);
      from = undefined;
    } else {
      from = undefined;
    }
  }
  return files.size || undefined;
}

function summarizePlan(plan: unknown): ProviderTurnSnapshot['plan'] {
  if (!Array.isArray(plan) || !plan.length) return;
  let completed = 0;
  let current: string | undefined;
  for (const item of plan) {
    if (typeof item?.step !== 'string') return;
    if (item.status === 'completed') completed++;
    else if (item.status === 'inProgress') current ??= brief(item.step);
    else if (item.status !== 'pending') return;
  }
  return { completed, total: plan.length, current };
}

export class CodexTurnProgress {
  private plan?: ProviderTurnSnapshot['plan'];
  private changedFiles?: number;
  // Keep only running MCP items. The last non-empty update wins, and an older
  // concurrent call can become visible again when the latest one finishes.
  private readonly tools = new Map<string, string | undefined>();

  static accepts(method: string, params: any) {
    return method === 'turn/plan/updated' || method === 'turn/diff/updated'
      || method === 'item/mcpToolCall/progress'
      || (['item/started', 'item/completed'].includes(method) && params.item?.type === 'mcpToolCall');
  }

  update(method: string, params: any) {
    switch (method) {
      case 'turn/plan/updated':
        this.plan = summarizePlan(params.plan);
        break;
      case 'turn/diff/updated':
        this.changedFiles = changedFileCount(params.diff);
        break;
      case 'item/started': {
        const id = params.item.id;
        if (typeof id === 'string' && id && !this.tools.has(id)) this.tools.set(id, undefined);
        break;
      }
      case 'item/mcpToolCall/progress': {
        const id = params.itemId;
        if (!this.tools.delete(id)) return;
        this.tools.set(id, brief(params.message));
        break;
      }
      case 'item/completed':
        this.tools.delete(params.item.id);
        break;
    }
  }

  snapshot(): ProviderTurnSnapshot {
    const toolProgress = Array.from(this.tools.values()).findLast(Boolean);
    return { plan: this.plan, changedFiles: this.changedFiles, toolProgress };
  }
}
