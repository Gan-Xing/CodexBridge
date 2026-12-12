import { readFileSync, writeFileSync } from 'node:fs';
import { commandRegistry } from '../src/core/command_registry.ts';

const guide = new URL('../docs/usage/weixin-slash-commands.md', import.meta.url);
const source = readFileSync(guide, 'utf8');
const start = '<!-- command-shortcuts:start -->';
const end = '<!-- command-shortcuts:end -->';
const [before, rest] = source.split(start);
if (!rest?.includes(end)) throw new Error('Command shortcut table markers missing');
const after = rest.slice(rest.indexOf(end) + end.length);
const rows = commandRegistry.map(({ name, shortcut }) => '| `/' + name + '` | `/' + shortcut + '` |');
const newline = source.includes('\r\n') ? '\r\n' : '\n';
const table = [start, '| Command | Shortcut |', '| --- | --- |', ...rows, end].join(newline);
const updated = before + table + after;
if (process.argv.includes('--check')) {
  if (updated !== source) throw new Error('Regenerate the command table with node scripts/update-weixin-command-guide.mjs');
} else {
  writeFileSync(guide, updated);
}
