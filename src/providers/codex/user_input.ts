import { randomBytes } from 'node:crypto';
import type { ProviderQuestion, ProviderQuestionSet, ProviderTurnControl } from '../../types/provider.js';

type RequestId = number | string;
type Question = ProviderQuestion & { id: string };
type Pending = {
  token: string;
  blocking: boolean;
  restricted: boolean;
  remaining: Question[];
  answers: Map<string, string>;
  prompt: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  confirm?: (outcome: 'answered' | 'uncertain') => void;
};

export function looksSensitive(text: string) {
  return /密码|口令|验证码|密钥|私钥|令牌|助记词|凭据|访问码|(?:api|secret|private|access)[ _-]?key|password|passphrase|passcode|(?:access|auth|refresh)[ _-]?token|verification code|\b(?:token|pin|otp|credentials?|secrets?|bearer|sk-\w{8,})\b/i.test(text);
}

// Treat the entire request as client-only if even one question cannot safely be shown.
function readQuestions(value: unknown): Question[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 8) return null;
  const questions: Question[] = [];
  let size = 0;
  for (const item of value) {
    if (!item || item.isSecret || typeof item.id !== 'string' || !item.id.trim()
      || questions.some(q => q.id === item.id) || typeof item.header !== 'string'
      || typeof item.question !== 'string' || !item.question.trim()) return null;
    const options = item.options ?? [];
    if (!Array.isArray(options) || options.length > 12) return null;
    const fields = [item.id, item.header, item.question];
    const choices: ProviderQuestion['options'] = [];
    for (const option of options) {
      if (!option || typeof option.label !== 'string' || !option.label.trim()
        || typeof option.description !== 'string') return null;
      fields.push(option.label, option.description);
      choices.push({ label: option.label, description: option.description });
    }
    for (const field of fields) {
      size += field.length;
      if (size > 3200 || looksSensitive(field)) return null;
    }
    questions.push({ id: item.id, key: 'q' + randomBytes(4).toString('hex'),
      header: item.header, question: item.question, options: choices });
  }
  return questions;
}

/** RPC ids, question ids and partial answers stay on the originating connection. */
export class CodexUserInputs {
  private readonly pending = new Map<RequestId, Pending>();
  private readonly seen = new Set<RequestId>();
  private notify?: (set: ProviderQuestionSet) => void;

  private view(entry: Pending): ProviderQuestionSet {
    const { token, blocking, restricted, remaining, prompt } = entry;
    return { token, blocking, restricted, signal: prompt.signal,
      questions: remaining.map(({ id: _id, ...question }) => question) };
  }

  list() {
    return Array.from(this.pending.values()).filter(entry => !entry.confirm).map(entry => this.view(entry));
  }

  subscribe(notify: (set: ProviderQuestionSet) => void) {
    this.notify = notify;
    for (const set of this.list()) notify(set);
  }

  add(id: RequestId, params: any) {
    if ((typeof id !== 'number' && typeof id !== 'string') || this.seen.has(id)) return;
    this.seen.add(id);
    const questions = readQuestions(params.questions);
    const entry: Pending = {
      token: randomBytes(8).toString('hex'), blocking: params.isBlocking !== false,
      restricted: !questions, remaining: questions ?? [], answers: new Map(), prompt: new AbortController(),
    };
    this.pending.set(id, entry);
    const ms = params.autoResolutionMs;
    if (!entry.blocking && Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647) {
      if (!ms) return this.resolve(id);
      entry.timer = setTimeout(() => this.resolve(id, 'uncertain'), ms);
      entry.timer.unref();
    }
    this.notify?.(this.view(entry));
  }

  resolve(id: RequestId, outcome: 'answered' | 'uncertain' = 'answered') {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.prompt.abort();
    entry.answers.clear();
    entry.confirm?.(outcome);
  }

  close() {
    this.notify = undefined;
    for (const id of this.pending.keys()) this.resolve(id, 'uncertain');
    this.seen.clear();
  }

  async answer(key: string, text: string, send: (message: unknown) => void): ReturnType<ProviderTurnControl['answer']> {
    if (!text.trim()) return 'expired';
    for (const [id, entry] of this.pending) {
      const index = entry.remaining.findIndex(q => q.key === key);
      if (index < 0 || entry.confirm || entry.restricted) continue;
      const [question] = entry.remaining.splice(index, 1);
      entry.answers.set(question.id, text);
      entry.prompt.abort();
      if (entry.remaining.length) {
        entry.prompt = new AbortController();
        return 'recorded';
      }
      const answers = Object.fromEntries(Array.from(entry.answers, ([qid, answer]) => [qid, { answers: [answer] }]));
      entry.answers.clear();
      // A synchronous acknowledgement can arrive from send(). Never replay an uncertain response.
      return new Promise<'answered' | 'uncertain'>(confirm => {
        entry.confirm = confirm;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this.resolve(id, 'uncertain'), 2500);
        try {
          send({ jsonrpc: '2.0', id, result: { answers } });
        } catch {
          this.resolve(id, 'uncertain');
        }
      });
    }
    return 'expired';
  }
}
