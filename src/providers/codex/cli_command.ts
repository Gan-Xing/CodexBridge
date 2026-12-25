import { existsSync } from 'node:fs';
import path from 'node:path';

// npm installs a batch shim on Windows. Launch its JS entry point directly so user input
// and environment identifiers never enter cmd.exe's parsing or expansion rules.
export function directCodexCommand(bin: string, args: string[]) {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const dir = path.dirname(bin);
    const entry = [
      path.join(dir, 'node_modules/@openai/codex/bin/codex.js'),
      path.resolve(dir, '../@openai/codex/bin/codex.js'),
    ].find(existsSync);
    if (!entry) return null;
    return { bin: process.execPath, args: [entry, ...args] };
  }
  if (/\.[cm]?js$/i.test(bin)) return { bin: process.execPath, args: [bin, ...args] };
  return { bin, args };
}

export interface CodexCliLaunchSpec {
  command: string;
  args: string[] | null;
  options: Record<string, unknown>;
  displayCommand: string;
}

export function createCodexCliLaunchSpec({
  command,
  args,
  platform = process.platform,
}: {
  command: string;
  args: string[];
  platform?: NodeJS.Platform;
}): CodexCliLaunchSpec {
  if (platform === 'win32' && /\.(cmd|bat)$/iu.test(command)) {
    return {
      command: buildWindowsShellCommandLine([command, ...args]),
      args: null,
      options: {
        shell: true,
        windowsHide: true,
      },
      displayCommand: command,
    };
  }
  return {
    command,
    args,
    options: {},
    displayCommand: command,
  };
}

function buildWindowsShellCommandLine(parts: string[]): string {
  return parts.map(quoteWindowsShellArgument).join(' ');
}

function quoteWindowsShellArgument(value: string): string {
  const normalized = String(value ?? '');
  if (!normalized) {
    return '""';
  }
  if (!/[\s"]/u.test(normalized)) {
    return normalized;
  }
  return `"${normalized.replace(/"/g, '""')}"`;
}
