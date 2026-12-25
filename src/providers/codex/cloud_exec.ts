import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { validCloudModel, validCloudEffort, type CloudSelection } from './cloud_models.js';
import { stageCloudImages, type CloudImage } from './cloud_images.js';
import { directCodexCommand } from './cli_command.js';
import { cloudFileAuthArgs, cloudLoginEnv, readCloudIdentity } from './cloud_identity.js';

export { checkCodexCli } from './cli_capabilities.js';

export interface CloudTurnOptions extends CloudSelection {
  bin: string;
  cwd: string;
  prompt: string;
  images?: readonly CloudImage[];
  imageRoot?: string;
  threadId?: string | null;
  environmentId?: string | null;
  signal?: AbortSignal;
  onThreadStarted?: (threadId: string) => void;
  timeoutMs?: number;
  codexHome?: string;
  authPath?: string;
  expectedIdentity?: string;
}

export interface CloudTurnResult {
  threadId: string;
  text: string;
}

const errors = {
  unsupported_cli: 'This Codex CLI does not support the requested Cloud options. Check codex exec --help.',
  selection: 'Cloud rejected the model or reasoning effort.',
  image: 'Unable to prepare Cloud screenshots.',
  image_limit: 'Cloud screenshots exceed the attachment limit.',
  launch: 'Could not start the Codex Cloud CLI.',
  auth: 'Sign in to Codex with a ChatGPT account that has Cloud access.',
  environment: 'Check the saved Codex Cloud environment and its repository access.',
  needs_input: 'The cloud thread is waiting for an approval or user input in an interactive client.',
  interrupted: 'Stopped waiting for the cloud turn. Check the cloud thread before retrying.',
  timeout: 'The cloud turn timed out locally. Check its state before retrying.',
  protocol: 'Codex Cloud returned an incomplete or unexpected response.',
  output_limit: 'The cloud event exceeded the local output limit.',
  failed: 'The Codex Cloud turn failed.',
} as const;

export class CloudTurnError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
    this.name = 'CloudTurnError';
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxFrameBytes = 4 * 1024 * 1024;
const defaultTimeoutMs = 60 * 60_000;

function classify(message: string): CloudTurnError {
  if (/(unexpected argument|unknown (argument|option)|unrecognized option)[^\n]*--(cloud|env|image|model|effort)\b/i.test(message)) {
    return new CloudTurnError('unsupported_cli');
  }
  if (/--cloud (?:does not support|cannot be combined with)[^\n]*(?:--image|--model|--effort)/i.test(message)) {
    return new CloudTurnError('unsupported_cli');
  }
  if (/unsupported --effort|cloud resume uses|(?:invalid|unsupported|unknown) (?:cloud )?(?:model|reasoning effort)|model (?:not found|is not available)/i.test(message)) {
    return new CloudTurnError('selection');
  }
  if (/waiting for approval|waiting for user input|requires (an? )?(approval|user input)|request_user_input/i.test(message)) {
    return new CloudTurnError('needs_input');
  }
  if (/unauthenticated|unauthorized|forbidden|\b(?:401|403)\b|chatgpt (login|account|authentication)|log(?:ged)? in|sign(?:ed)? in|codex login/i.test(message)) {
    return new CloudTurnError('auth');
  }
  if (/cloud environment|saved environment|environment (id|not found)|github (repository|origin)|repository access/i.test(message)) {
    return new CloudTurnError('environment');
  }
  return new CloudTurnError('failed');
}

function terminate(child: ChildProcessWithoutNullStreams, force: boolean) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    // The npm launcher may own a second process running the native CLI.
    const killer = spawn('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore', windowsHide: true,
    });
    killer.on('error', () => child.kill());
    killer.unref();
    return;
  }
  try {
    process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // The CLI may already have exited.
  }
}

export async function runCloudTurn(options: CloudTurnOptions): Promise<CloudTurnResult> {
  const { bin, prompt, threadId, environmentId, signal } = options;
  if (signal?.aborted) throw new CloudTurnError('interrupted');
  if (!prompt.trim() || !bin || (threadId != null && !uuid.test(threadId))) throw new CloudTurnError('protocol');
  if (environmentId != null && (threadId || !/^[a-z0-9][a-z0-9._-]{0,255}$/i.test(environmentId))) {
    throw new CloudTurnError('environment');
  }
  const { model, effort } = options;
  if ((model != null && (threadId || !validCloudModel(model))) || (effort != null && !validCloudEffort(effort))) {
    throw new CloudTurnError('selection');
  }
  const { codexHome, authPath, expectedIdentity } = options;
  const personal = [codexHome, authPath, expectedIdentity].some(value => value !== undefined);
  const checkIdentity = () => {
    if (!personal) return;
    if (!codexHome || !authPath || !expectedIdentity || !path.isAbsolute(codexHome) || !path.isAbsolute(authPath)
      || path.resolve(authPath) !== path.join(path.resolve(codexHome), 'auth.json')
      || readCloudIdentity(authPath) !== expectedIdentity) throw new CloudTurnError('auth');
  };
  checkIdentity();
  const args = ['exec', ...(personal ? cloudFileAuthArgs : []), '--cloud', '--json'];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (threadId) args.push('resume', threadId);
  else if (environmentId) args.push('--env', environmentId);
  if (!options.images?.length) return execute(options, [...args, '-'], checkIdentity);
  let staged: ReturnType<typeof stageCloudImages>;
  try { staged = stageCloudImages(options.imageRoot, options.images, prompt); }
  catch { throw new CloudTurnError('image'); }
  let removed = false;
  const dispose = () => {
    if (removed) return;
    // Cleanup cannot reverse a submitted task. Retry on close or the next
    // service startup if Windows still has an open handle on the directory.
    try { staged.dispose(); removed = true; } catch { /* retry later */ }
  };
  try {
    for (const file of staged.files) args.push('--image', file);
    // --image takes multiple values on exec. Keep stdin out of the image list.
    return await execute({ ...options, onThreadStarted(id) {
      // The CLI has already captured the image bytes before announcing its thread.
      dispose();
      options.onThreadStarted?.(id);
    } }, [...args, '--', '-'], checkIdentity);
  } finally { dispose(); }
}

async function execute(options: CloudTurnOptions, args: string[], checkIdentity: () => void): Promise<CloudTurnResult> {
  const { bin, cwd, prompt, threadId, signal, onThreadStarted, codexHome } = options;
  const personal = !!codexHome;
  const command = directCodexCommand(bin, args);
  if (!command) throw new CloudTurnError('launch');
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(command.bin, command.args, {
      cwd, ...(personal ? { env: cloudLoginEnv(codexHome) } : {}),
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true,
    });
  } catch {
    throw new CloudTurnError('launch');
  }

  return new Promise<CloudTurnResult>((resolve, reject) => {
    let id: string | undefined;
    let answer = '';
    let completed = false;
    let terminalFailure = false;
    let streamError: CloudTurnError | undefined;
    let stopped: CloudTurnError | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let stderr = '';
    let fragments: Buffer[] = [];
    let fragmentBytes = 0;

    const stop = (error: CloudTurnError) => {
      if (stopped) return;
      stopped = error;
      terminate(child, false);
      killTimer = setTimeout(() => terminate(child, true), 2_000);
      killTimer.unref();
    };
    const abort = () => stop(new CloudTurnError('interrupted'));
    const timeout = setTimeout(() => stop(new CloudTurnError('timeout')), options.timeoutMs ?? defaultTimeoutMs);
    timeout.unref();

    const frame = (line: Buffer) => {
      if (stopped || !line.length) return;
      try {
        const event = JSON.parse(line.toString('utf8'));
        if (event.type === 'thread.started') {
          const next = event.thread_id;
          const expected = id ?? threadId;
          if (typeof next !== 'string' || !uuid.test(next) || (expected && expected.toLowerCase() !== next.toLowerCase())) {
            throw new CloudTurnError('protocol');
          }
          if (!id) {
            checkIdentity();
            id = next;
            onThreadStarted?.(id);
          }
        } else if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
          const { phase, text } = event.item;
          if ((phase == null || phase === 'final_answer') && typeof text === 'string') answer = text;
        } else if (event.type === 'turn.completed') {
          completed = true;
        } else if (event.type === 'turn.failed' || event.type === 'error') {
          const detail = event.error?.message ?? event.message;
          streamError = classify(typeof detail === 'string' ? detail : '');
          if (event.type === 'turn.failed') terminalFailure = true;
        }
      } catch (error) {
        stop(error instanceof CloudTurnError ? error : new CloudTurnError('protocol'));
      }
    };
    child.stdout.on('data', (bytes: Buffer) => {
      let start = 0;
      while (start < bytes.length && !stopped) {
        const end = bytes.indexOf(10, start);
        const part = bytes.subarray(start, end === -1 ? bytes.length : end);
        fragmentBytes += part.length;
        if (fragmentBytes > maxFrameBytes) return stop(new CloudTurnError('output_limit'));
        if (part.length) fragments.push(part);
        if (end === -1) break;
        frame(fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, fragmentBytes));
        fragments = [];
        fragmentBytes = 0;
        start = end + 1;
      }
    });
    child.stderr.setEncoding('utf8').on('data', (data: string) => {
      // Keep only a bounded diagnostic tail. Raw diagnostics can contain credentials or prompts.
      stderr = (stderr + data).slice(-8_192);
    });
    child.on('error', () => stop(new CloudTurnError('launch')));
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // Early CLI exit closes stdin; its exit code and diagnostics have the actual cause.
      if (error.code !== 'EPIPE') stop(new CloudTurnError('failed'));
    });
    child.once('close', (code, exitSignal) => {
      if (!stopped && fragmentBytes) frame(Buffer.concat(fragments, fragmentBytes));
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (stopped) return reject(stopped);
      if (exitSignal) return reject(new CloudTurnError('interrupted'));
      if (code !== 0 || terminalFailure || !completed) {
        const diagnostic = classify(stderr);
        if (diagnostic.code !== 'failed') return reject(diagnostic);
        if (streamError) return reject(streamError);
        return reject(code === 0 && !terminalFailure ? new CloudTurnError('protocol') : diagnostic);
      }
      if (!id || !answer.trim()) return reject(new CloudTurnError('protocol'));
      try { checkIdentity(); } catch (error) { return reject(error); }
      resolve({ threadId: id, text: answer });
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    else child.stdin.end(prompt, 'utf8');
  });
}
