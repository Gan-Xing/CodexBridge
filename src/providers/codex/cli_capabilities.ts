import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { directCodexCommand } from './cli_command.js';

const execFileAsync = promisify(execFile);

async function inspect(bin: string, ...args: string[]): Promise<string> {
  const command = directCodexCommand(bin, args);
  if (!command) throw new Error('Unsupported CLI launcher');
  const { stdout } = await execFileAsync(command.bin, command.args, {
    windowsHide: true, timeout: 6000, maxBuffer: 256 * 1024, encoding: 'utf8',
  });
  return stdout;
}

export interface CodexProtocolCapabilities {
  approvalsReviewer: boolean;
  reviewerUpdate: boolean;
  goals: boolean;
  audioInput?: boolean;
  goalBudget?: boolean;
  threadUsage?: boolean;
}

// The app-server schema describes the installed binary, including prereleases
// and custom builds. Generating it never starts an app-server or creates a thread.
export async function readCodexProtocol(bin: string): Promise<CodexProtocolCapabilities | null> {
  let dir: string | undefined;
  try {
    dir = await mkdtemp(path.join(os.tmpdir(), 'codexbridge-schema-'));
    await inspect(bin, 'app-server', 'generate-json-schema', '--experimental', '--out', dir);
    const read = async (name: string) => JSON.parse(await readFile(path.join(dir, name + '.json'), 'utf8'));
    const requests = await read('ClientRequest');
    const methods = new Set(requests.oneOf.map(entry => entry.properties?.method?.enum?.[0]));
    const definitions = requests.definitions;
    const values = definitions.ApprovalsReviewer?.enum ?? [];
    const goals = ['thread/goal/get', 'thread/goal/set', 'thread/goal/clear'].every(method => methods.has(method));
    const variants = definitions.UserInput?.oneOf;
    const audio = Array.isArray(variants) && variants.find(entry => entry?.properties?.type?.enum?.includes('audio'));
    const goal = definitions.ThreadGoalSetParams?.properties;
    const [start, resume] = await Promise.all([read('v2/ThreadStartResponse'), read('v2/ThreadResumeResponse')]);
    return {
      approvalsReviewer: values.includes('user') && values.includes('auto_review')
        && methods.has('thread/start') && methods.has('thread/resume') && methods.has('turn/start')
        && Boolean(definitions.ThreadStartParams?.properties?.approvalsReviewer)
        && Boolean(definitions.TurnStartParams?.properties?.approvalsReviewer)
        && Boolean(start.properties?.approvalsReviewer) && Boolean(resume.properties?.approvalsReviewer),
      reviewerUpdate: methods.has('thread/settings/update')
        && Boolean(definitions.ThreadSettingsUpdateParams?.properties?.approvalsReviewer),
      goals,
      audioInput: methods.has('turn/start') && Boolean(audio?.properties?.url ||
        (Array.isArray(audio?.anyOf) && audio.anyOf.some(entry => entry?.properties?.url))),
      goalBudget: goals && methods.has('thread/loaded/list') && Boolean(goal?.tokenBudget && goal?.origin
        && definitions.ThreadGoalMutationOrigin?.enum?.includes('user')
        && definitions.ThreadGoalStatus?.enum?.includes('paused')),
      threadUsage: methods.has('account/usage/read') && Boolean(definitions.GetAccountTokenUsageParams?.properties?.threadId),
    };
  } catch {
    return null;
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 2 });
  }
}

export function supportsReviewerSwitching(protocol: CodexProtocolCapabilities | null): boolean {
  return Boolean(protocol?.approvalsReviewer && protocol.reviewerUpdate);
}

export async function inspectCloudExec(bin: string) {
  const [exec, resume] = await Promise.all([
    inspect(bin, 'exec', '--help').catch(() => ''),
    inspect(bin, 'exec', 'resume', '--help').catch(() => ''),
  ]);
  const cloud = /(?:^|\s)--cloud(?=\s|$)/u.test(exec) && /(?:^|\s)--json(?=\s|$)/u.test(exec) && /\bresume\b/u.test(exec);
  const flag = (help: string, name: string) =>
    new RegExp('^\\s*(?:-\\w,\\s+)?--' + name + '(?=\\s|=|$)', 'mu').test(help);
  return {
    cloud, cloudEnvironment: /(?:^|\s)--env(?=\s|=|$)/u.test(exec),
    cloudImages: cloud && flag(exec, 'image'),
    cloudResumeImages: cloud && flag(resume, 'image'),
    cloudModel: cloud && flag(exec, 'model'),
    cloudEffort: cloud && flag(exec, 'effort'),
    cloudResumeEffort: cloud && flag(resume, 'effort'),
  };
}

export async function checkCodexCli(bin: string) {
  const help = (...args: string[]) => inspect(bin, ...args).catch(() => '');
  const [version, server, login, cloud, protocol] = await Promise.all([
    help('--version'), help('app-server', '--help'), help('login', '--help'), inspectCloudExec(bin),
    readCodexProtocol(bin),
  ]);
  return {
    version: version.match(/^codex(?:-cli)?\s+(\d+\.\d+\.\d+[\w.+-]*)$/mu)?.[1] ?? null,
    appServer: /(?:^|\s)--listen(?=\s|=|$)/u.test(server),
    deviceLogin: /(?:^|\s)--device-auth(?=\s|$)/u.test(login),
    ...cloud,
    protocol,
  };
}

export function missingCodexCapabilities(report: Awaited<ReturnType<typeof checkCodexCli>>, localOnly: boolean): string[] {
  const missing: string[] = [];
  if (!report.appServer) missing.push('app-server --listen');
  if (!report.protocol) missing.push('app-server schema unavailable');
  else {
    if (!report.protocol.approvalsReviewer) missing.push('approvalsReviewer');
    if (!report.protocol.reviewerUpdate) missing.push('thread/settings/update');
  }
  if (!localOnly) {
    if (!report.deviceLogin) missing.push('login --device-auth');
    if (!report.cloud) missing.push('exec --cloud --json with resume');
    if (!report.cloudEnvironment) missing.push('exec --env');
  }
  return missing;
}
