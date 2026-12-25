import type { ParsedBridgeCommand } from './command_parser.js';
import type { ProviderThreadGoal } from '../types/provider.js';

export type GoalIntent = {
  action: 'show' | 'save' | 'start' | 'budget' | 'pause' | 'resume' | 'clear';
  objective?: string;
  tokenBudget?: number | null;
};

function budget(text: string) {
  return /^[1-9][0-9]*$/u.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : undefined;
}

export function goalIntent(command: ParsedBridgeCommand): GoalIntent | null {
  const action = command.action;
  const text = command.bodyText.trim();
  if (!action) return text ? { action: 'save', objective: text } : { action: 'show' };
  if (action === 'start' || action === 'resume') {
    const result: GoalIntent = { action };
    let body = text;
    if (!command.literal) {
      const selector = /^(?:-b|--budget)\s+(\S+)(?:\s+|$)/u.exec(body);
      if (selector) {
        const amount = budget(selector[1]);
        if (!amount) return null;
        result.tokenBudget = amount;
        body = body.slice(selector[0].length);
      }
      if (/^--\s/u.test(body)) body = body.slice(2).trimStart();
      else if (body.startsWith('-')) return null;
    }
    if (body && action === 'resume') return null;
    if (body) result.objective = body;
    return result;
  }
  if (action === 'budget') {
    if (text === 'off') return { action, tokenBudget: null };
    const amount = budget(text);
    return amount ? { action, tokenBudget: amount } : null;
  }
  if (text || command.literal) return null;
  if (action === 'pause' || action === 'clear' || action === 'show') return { action };
  return null;
}

type Say = (zh: string, en: string) => string;
export const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;

export function goalBudget(goal: ProviderThreadGoal, say: Say): string {
  const { tokensUsed: used, tokenBudget: budget, timeUsedSeconds: seconds } = goal;
  const values: string[] = [];
  if (isCount(used)) values.push(say('已用 ' + used, used + ' used'));
  if (isCount(budget)) {
    values.push(say('上限 ' + budget, 'limit ' + budget));
    if (isCount(used)) {
      const left = Math.max(0, budget - used);
      values.push(say('剩余 ' + left, left + ' remaining'));
    }
  } else if (budget === null) values.push(say('未设 token 上限', 'no token limit'));
  if (isCount(seconds)) values.push(say('用时 ' + seconds + ' 秒', seconds + 's elapsed'));
  return values.length ? [say('目标预算（token）', 'Goal budget (tokens)'), ...values].join(' · ') : '';
}

export function goalStateKey(status: string) {
  switch (String(status ?? '').trim().toLowerCase().replace(/[-_]/gu, '')) {
    case 'active': return 'stateActive';
    case 'paused': return 'statePaused';
    case 'blocked': return 'stateBlocked';
    case 'usagelimited': return 'stateUsageLimited';
    case 'budgetlimited': return 'stateBudgetLimited';
    case 'complete':
    case 'completed': return 'stateComplete';
    default: return 'stateUnknown';
  }
}
