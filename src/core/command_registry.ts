export interface BridgeCommandOption {
  name: string;
  shortcut: string;
  parameter: string;
}

export interface BridgeCommandAction {
  options?: readonly BridgeCommandOption[];
  acceptsText?: boolean;
  identifiersOrText?: boolean;
  name: string;
  shortcut: string;
  aliases: readonly string[];
  /** Legacy spellings with their own dispatch behavior, e.g. read-only "pinned". */
  preserveSpellings?: readonly string[];
  children?: readonly BridgeCommandAction[];
  /** Number of positional arguments before nested options, e.g. result <number> file. */
  childOffsets?: readonly number[];
  childParameter?: string;
}

export interface BridgeCommandTarget {
  name: '--cloud' | '--local';
  shortcut: '-c' | '-l';
  command: string;
  action?: string;
  variant?: string;
}

export interface BridgeCommandDefinition {
  fixedArgs?: boolean;
  name: string;
  shortcut: string;
  aliases: readonly string[];
  actions: readonly BridgeCommandAction[];
  targets: readonly BridgeCommandTarget[];
}

function action(name: string, shortcut: string, ...aliases: string[]): BridgeCommandAction {
  return { name, shortcut, aliases };
}

function textAction(name: string, shortcut: string, ...aliases: string[]): BridgeCommandAction {
  return { ...action(name, shortcut, ...aliases), acceptsText: true };
}

function threadTargets(name: string, shortcut: string, ...aliases: string[]): BridgeCommandAction {
  return { ...textAction(name, shortcut, ...aliases), identifiersOrText: true };
}

function command(name: string, shortcut: string, actions: readonly BridgeCommandAction[] = [],
  aliases: readonly string[] = [], targets: readonly BridgeCommandTarget[] = []): BridgeCommandDefinition {
  return { name, shortcut, aliases: [shortcut, ...aliases], actions, targets };
}

function fixedCommand(...args: Parameters<typeof command>): BridgeCommandDefinition {
  return { ...command(...args), fixedArgs: true };
}

const list = action('list', '-ls');
const show = action('show', '-s');
const search = textAction('search', '-q');
const cancel = action('cancel', '-x');
const confirm = action('confirm', '-ok', 'ok');
const edit = textAction('edit', '-e');
const reload = action('reload', '-r');
const toggle = [action('on', '-1'), action('off', '-0')];
const enableDisable = [action('on', '-1', 'enable'), action('off', '-0', 'disable')];
const records = [
  action('list', '-ls', 'ls', 'status'), search, show, action('done', '-f', 'complete'),
  action('archive', '-d', 'delete', 'del'), confirm, edit, cancel,
];
export const cloudEnvironmentOption: BridgeCommandOption = { name: '--env', shortcut: '-e', parameter: '<id>' };
const cloudImageOption: BridgeCommandOption = { name: '--image', shortcut: '-i', parameter: '' };
const cloudModelOption: BridgeCommandOption = { name: '--model', shortcut: '-m', parameter: '<model>' };
const cloudEffortOption: BridgeCommandOption = { name: '--effort', shortcut: '-r', parameter: '<level>' };
const cloudNew = { ...textAction('new', '-n'), options: [cloudEnvironmentOption, cloudModelOption, cloudEffortOption, cloudImageOption] };
const cloudReply = { ...textAction('reply', '-q'), options: [cloudEffortOption, cloudImageOption] };
const cloudList = { ...list, children: [action('next', '-nx'), action('prev', '-pv')] };
const cloudLogin = { ...action('login', '-lg'), children: [action('status', '-s'), cancel, action('logout', '-out')] };
const agentConfirm: BridgeCommandAction = {
  ...textAction('confirm', '-ok', 'c'), childOffsets: [0, 1], childParameter: '[number]',
  children: [textAction('approve', '-y', 'approved', 'accept', '确认'), textAction('reject', '-n', 'rejected', 'decline', 'deny', '拒绝', '驳回', '不同意')],
};
const agentResult: BridgeCommandAction = {
  ...action('result', '-r', 'res'), childOffsets: [1], childParameter: '<number>', children: [action('file', '-f', 'md', 'markdown', 'export')],
};
const pluginAlias: BridgeCommandAction = {
  ...action('alias', '-al', 'aliases'), children: [action('clear', '-d', 'del', 'rm'), action('confirm', '-ok')],
};

const cloud = (subcommand: string, variant?: string): BridgeCommandTarget =>
  ({ name: '--cloud', shortcut: '-c', command: 'cloud', action: subcommand, variant });
const local = (command: string, subcommand?: string): BridgeCommandTarget =>
  ({ name: '--local', shortcut: '-l', command, action: subcommand });

export const commandRegistry: readonly BridgeCommandDefinition[] = [
  command('new', 'n', [], [], [cloud('new', 'nc')]),
  command('threads', 'th', [action('all', '-a'), { ...threadTargets('pin', '-p', 'pinned'), preserveSpellings: ['pinned'] }, threadTargets('unpin', '-u'),
    threadTargets('archive', '-d', 'del', 'delete'), threadTargets('restore', '-r'), confirm, cancel], [], [cloud('list')]),
  fixedCommand('open', 'o', [], [], [cloud('open'), local('cloud', 'local')]),
  fixedCommand('status', 'st', [action('details', '-d', 'detail', 'full', '--details')], ['where'], [cloud('status')]),
  command('cloud', 'cl', [action('help', '-h'), cloudLogin, cloudNew, cloudList, action('open', '-o'), action('status', '-s'),
    action('result', '-r'), cloudReply, action('models', '-ms'), action('model', '-m'), confirm, cancel, action('local', '-b', 'exit')]),
  fixedCommand('stop', 'sp', [], ['interrupt'], [local('stop')]),
  command('steer', 'su', [], ['补充']),
  command('answer', 'an', [], ['回答']),
  fixedCommand('voice', 'vc', [confirm, cancel], ['语音']),
  fixedCommand('retry', 'rt', [], [], [local('retry')]),
  fixedCommand('delivery', 'dl', [action('confirm', '-ok'), action('resend', '-r'), action('dismiss', '-d')]),
  command('helps', 'h', [], ['help']),
  fixedCommand('usage', 'us'),
  fixedCommand('login', 'lg', [list, cancel], [], [cloud('login')]),
  fixedCommand('uploads', 'up', [action('status', '-s'), cancel], ['ul']),
  command('search', 'se'),
  fixedCommand('next', 'nx'),
  fixedCommand('prev', 'pv'),
  fixedCommand('peek', 'pk'),
  command('rename', 'rn'),
  fixedCommand('reconnect', 'rc'),
  fixedCommand('restart', 'rs'),
  fixedCommand('provider', 'pd'),
  fixedCommand('models', 'ms', [], [], [cloud('models')]),
  fixedCommand('model', 'm', [action('default', '-d', 'reset')], [], [cloud('model')]),
  fixedCommand('personality', 'psn'),
  command('instructions', 'ins', [textAction('set', '-s'), edit, action('clear', '-d'), confirm, cancel]),
  fixedCommand('fast', 'f', toggle),
  fixedCommand('plan', 'pl', toggle),
  fixedCommand('experimental', 'exp', [list, show, ...enableDisable], ['experiment', 'experiments']),
  fixedCommand('compact', 'cp'),
  command('goal', 'gl', [action('show', '-s', 'status'), textAction('start', '-go'),
    action('budget', '-b'), action('pause', '-p'), action('resume', '-r'), action('clear', '-d', 'reset', 'off', 'stop')]),
  command('review', 'rv', [action('base', '-b'), action('commit', '-c'), textAction('custom', '-i')]),
  fixedCommand('skills', 'sk', [list, search, show, ...enableDisable, reload]),
  fixedCommand('plugins', 'pg', [action('featured', '-f', 'default'), list, textAction('search', '-q', 'find'), show,
    action('add', '-a', 'install'), action('del', '-d', 'uninstall', 'remove', 'rm'), reload, pluginAlias]),
  fixedCommand('apps', 'ap', [action('default', '-f'), action('all', '-a'), list, search, show, ...enableDisable, action('auth', '-au')]),
  fixedCommand('mcp', 'mc', [action('list', '-ls', 'default'), reload, ...toggle, action('auth', '-au')]),
  command('use', 'u'),
  command('automation', 'auto', [textAction('add', '-a'), list, show, action('pause', '-p'), action('resume', '-r'),
    textAction('rename', '-n'), action('delete', '-d', 'del'), action('confirm', '-ok'), edit, cancel]),
  command('agent', 'ag', [textAction('add', '-a'), action('list', '-ls', 'ls'), action('show', '-s', 's'), agentResult,
    action('send', '-f', 'resend'), action('stop', '-p'), action('retry', '-rt', 'rt'), action('delete', '-d', 'del'),
    textAction('rename', '-n'), agentConfirm, edit, cancel]),
  fixedCommand('weibo', 'wb', [action('top', '-t', 'hot')]),
  command('assistant', 'as', records),
  command('log', 'lo', records),
  command('todo', 'td', records),
  command('remind', 'rmd', records),
  command('note', 'nt', records),
  fixedCommand('permissions', 'perm'),
  fixedCommand('allow', 'al'),
  fixedCommand('deny', 'dn'),
  fixedCommand('lang', 'ln'),
];

function addUnique(tokens: Set<string>, token: string, scope: string) {
  if (!token || tokens.has(token)) throw new Error(`Missing or duplicate command key "${token}" in ${scope}`);
  tokens.add(token);
}

function validateActions(actions: readonly BridgeCommandAction[], tokens: Set<string>, scope: string) {
  for (const item of actions) {
    if (!/^-[a-z0-9]+$/.test(item.shortcut)) throw new Error(`Missing action shortcut for ${scope} ${item.name}`);
    for (const token of [item.name, item.shortcut, ...item.aliases]) addUnique(tokens, token, scope);
    const childTokens = new Set<string>();
    const childScope = `${scope} ${item.name}`;
    validateActions(item.children ?? [], childTokens, childScope);
    for (const option of item.options ?? []) {
      addUnique(childTokens, option.name, childScope);
      addUnique(childTokens, option.shortcut, childScope);
    }
  }
}

export function validateCommandRegistry(registry: readonly BridgeCommandDefinition[]): void {
  const names = new Set<string>();
  for (const item of registry) {
    if (!item.shortcut || !item.aliases.includes(item.shortcut)) throw new Error(`Missing command shortcut for ${item.name}`);
    for (const token of [item.name, ...item.aliases]) addUnique(names, token, '/');
    const tokens = new Set<string>();
    validateActions(item.actions, tokens, item.name);
    for (const target of item.targets) {
      addUnique(tokens, target.name, item.name);
      addUnique(tokens, target.shortcut, item.name);
      if (target.variant) addUnique(names, target.variant, '/');
    }
  }
  for (const item of registry) {
    for (const target of item.targets) {
      const destination = registry.find(def => def.name === target.command);
      if (!destination || (target.action && !destination.actions.some(sub => sub.name === target.action))) {
        throw new Error(`Unknown destination for /${item.name} ${target.name}`);
      }
    }
  }
}
validateCommandRegistry(commandRegistry);

const definitions = new Map<string, BridgeCommandDefinition>();
for (const item of commandRegistry) {
  for (const token of [item.name, ...item.aliases]) definitions.set(token, item);
  for (const target of item.targets) if (target.variant) definitions.set(target.variant, item);
}

export function getCommandDefinition(nameOrAlias: string): BridgeCommandDefinition | undefined {
  return definitions.get(nameOrAlias.trim().replace(/^\//, '').toLowerCase());
}

export function getCommandAction(actions: readonly BridgeCommandAction[], token: string): BridgeCommandAction | undefined {
  return actions.find(item => item.name === token || item.shortcut === token || item.aliases.includes(token));
}

export function renderCommandShortcuts(nameOrAlias: string, options: { weixin?: boolean } = {}): string[] {
  const item = getCommandDefinition(nameOrAlias);
  if (!item || (options.weixin === false && ['cloud', 'delivery'].includes(item.name))) return [];
  const lines = [`/${item.name} → /${item.shortcut}`];
  for (const target of options.weixin === false ? [] : item.targets) {
    const variant = target.variant ? ` · /${target.variant}` : '';
    lines.push(`/${item.name} ${target.name} → /${item.shortcut} ${target.shortcut}${variant}`);
    const destination = getCommandDefinition(target.command)?.actions.find(sub => sub.name === target.action);
    for (const child of destination?.children ?? []) {
      lines.push(`/${item.name} ${target.name} ${child.name} → /${item.shortcut} ${target.shortcut} ${child.shortcut}`);
    }
  }
  for (const sub of item.actions) {
    lines.push(`/${item.name} ${sub.name} → /${item.shortcut} ${sub.shortcut}`);
    for (const child of sub.children ?? []) {
      const parameter = sub.childParameter ? ` ${sub.childParameter}` : '';
      lines.push(`/${item.name} ${sub.name}${parameter} ${child.name} → /${item.shortcut} ${sub.shortcut}${parameter} ${child.shortcut}`);
    }
    for (const option of sub.options ?? []) {
      const variant = commandRegistry.flatMap(owner => owner.targets)
        .find(target => target.command === item.name && target.action === sub.name && target.variant)?.variant;
      const short = variant ? '/' + variant : `/${item.shortcut} ${sub.shortcut}`;
      const parameter = option.parameter ? ' ' + option.parameter : '';
      lines.push(`/${item.name} ${sub.name} ${option.name}${parameter} → ${short} ${option.shortcut}${parameter}`);
    }
  }
  return lines;
}
