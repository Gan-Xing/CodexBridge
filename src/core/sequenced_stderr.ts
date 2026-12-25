import { createHash } from 'node:crypto';

let globalLogSequence = 0;

type SequencedStderrOptions = {
  envVar?: string | null;
};

function shouldWrite(envVar: string | null | undefined): boolean {
  return !envVar || process.env[envVar] === '1';
}

function nextSequence(): number {
  globalLogSequence += 1;
  return globalLogSequence;
}

export function writeSequencedStderrLine(
  message: string,
  {
    envVar = null,
  }: SequencedStderrOptions = {},
): void {
  if (!shouldWrite(envVar)) {
    return;
  }
  const normalized = String(message ?? '').trim();
  const lines = normalized
    .split(/\r?\n/gu)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) {
    return;
  }
  for (const line of lines) {
    process.stderr.write(`[${nextSequence()}] ${line}\n`);
  }
}

function operationalFields(payload: unknown): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (!payload || typeof payload !== 'object') return fields;
  const safeNames = ['type', 'method', 'status', 'model', 'platform', 'outputState', 'completionMode', 'finalSource'];
  for (const [key, value] of Object.entries(payload)) {
    if (key === 'scopeId' && typeof value === 'string') {
      fields.scope = createHash('sha256').update(value).digest('hex').slice(0, 12);
    } else if (typeof value === 'number' && Number.isFinite(value)
      && (/Count$|Ms$|Bytes$/.test(key) || ['attempt','maxAttempts','errorCode','status'].includes(key))) {
      fields[key] = value;
    } else if (['delivered','success','ok','rateLimited'].includes(key) && typeof value === 'boolean') {
      fields[key] = value;
    } else if (safeNames.includes(key) && typeof value === 'string' && /^[a-zA-Z0-9._/:+-]{1,80}$/.test(value)) {
      fields[key] = value;
    } else if ((key === 'messageId' || key === 'receiptId') && typeof value === 'string' && /^\d{1,22}$/.test(value)) {
      fields[key] = value;
    } else if ((key === 'error' || key === 'errorMessage') && value) {
      const message = String(value);
      if (/timeout|timed out/i.test(message)) fields.errorKind = 'timeout';
      else if (/session expired|unauthori[sz]ed|token_revoked/i.test(message)) fields.errorKind = 'authentication';
      else if (/rate.?limit|too many requests/i.test(message)) fields.errorKind = 'rate_limit';
      else fields.errorKind = 'error';
    }
  }
  return fields;
}

export function writeSequencedDebugLog(
  tag: string,
  event: string,
  payload: unknown,
  {
    envVar = 'CODEXBRIDGE_DEBUG_WEIXIN',
  }: SequencedStderrOptions = {},
): void {
  if (!shouldWrite(envVar)) {
    return;
  }
  try {
    const operational = envVar === null && process.env.CODEXBRIDGE_DEBUG_WEIXIN !== '1';
    const serialized = JSON.stringify(operational ? operationalFields(payload) : payload, (_key, value) => {
      if (typeof value !== 'string') return value;
      if (/(?:打开 |Open )https:\/\/(?:auth\.openai\.com|chatgpt\.com)\//i.test(value)) return '[Cloud device sign-in]';
      return redactVoiceDebug(value);
    });
    writeSequencedStderrLine(`[${tag}] ${event} ${serialized}`);
  } catch {
    writeSequencedStderrLine(`[${tag}] ${event}`);
  }
}

export function redactVoiceDebug(value: string) {
  return /data:audio\/|\/(?:vc|voice|语音)\s+(?:-?ok|confirm)\s+[0-9a-f]{8}/iu.test(value)
    ? '[voice]' : value;
}
