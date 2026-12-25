import type { ProviderQuestionSet, ProviderTurnControl } from '../types/provider.js';
import type { Translator } from '../i18n/index.js';

export function renderTurnQuestions(sets: ProviderQuestionSet[], i18n: Translator, requireKey = false) {
  const lines: string[] = [];
  const multiple = requireKey || sets.length > 1 || sets[0]?.questions.length > 1;
  for (const set of sets) {
    lines.push(i18n.t(set.blocking ? 'weixin.turn.required' : 'weixin.turn.optional'));
    if (set.restricted) {
      lines.push(i18n.t('weixin.turn.restricted'));
      continue;
    }
    for (const q of set.questions) {
      lines.push([q.key, q.header].filter(Boolean).join(' · '), q.question);
      q.options.forEach((opt, index) => {
        lines.push([String(index + 1) + '. ' + opt.label, opt.description].filter(Boolean).join(' — '));
      });
    }
    const bare = !multiple && set.blocking && set.questions[0].options.length > 0;
    lines.push(i18n.t(multiple ? 'weixin.turn.needKey' : bare ? 'weixin.turn.numberHint' : 'weixin.turn.textHint'));
  }
  return lines.join('\n');
}

export async function answerTurnQuestion(
  control: ProviderTurnControl, input: string, { bare, literal, approval }: { bare: boolean; literal: boolean; approval: boolean },
) {
  const sets = control.questions();
  if (!sets.length) return 'empty';
  if (sets.every(set => set.restricted)) return 'restricted';
  if (bare && approval) return 'explicit';
  const key = !literal && input.match(/^(q[a-f0-9]{8})(?=\s|$)/i)?.[1].toLowerCase();
  if (!key && (sets.length !== 1 || sets[0].questions.length !== 1)) return 'needKey';
  const question = key ? sets.flatMap(set => set.questions).find(q => q.key === key) : sets[0].questions[0];
  if (!question) return 'expired';
  if (bare && (!sets[0].blocking || !question.options.length)) return 'explicit';
  const body = key ? input.slice(key.length).trimStart() : input;
  const asText = literal || /^--(?:\s|$)/.test(body);
  const text = !literal && asText ? body.slice(2).trimStart() : body;
  if (!text.trim()) return 'textHint';
  if (!asText && question.options.length && /^\d+$/.test(text.trim())) {
    const option = question.options[Number(text) - 1];
    if (!option) return 'invalid';
    return control.answer(question.key, option.label);
  }
  return control.answer(question.key, text);
}
