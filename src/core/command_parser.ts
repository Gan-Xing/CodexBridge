import { getCommandAction, getCommandDefinition, type BridgeCommandAction } from './command_registry.js';

interface ParsedSlashCommand {
  name: string;
  args: string[];
  raw: string;
}

export function parseSlashCommand(text: string): ParsedSlashCommand | null {
  const raw = text.trim();
  if (!raw.startsWith('/')) {
    return null;
  }
  const body = raw.slice(1).trim();
  if (!body) {
    return null;
  }
  const [namePart, ...argParts] = body.split(/\s+/u);
  const name = namePart.trim().toLowerCase();
  if (!name) {
    return null;
  }
  return {
    name,
    args: argParts,
    raw,
  };
}

export interface ParsedBridgeCommand extends ParsedSlashCommand {
  /** Normalized arguments, preserving whitespace inside the untouched message body. */
  argumentText: string;
  action: string | null;
  bodyText: string;
  nestedAction: string | null;
  nestedParameters: string[];
  /** Original text following the parsed command, positional selectors, options and optional --. */
  tailText: string;
  target: 'cloud' | 'local' | null;
  helpRequested: boolean;
  literal: boolean;
  environmentId: string | null;
  environmentError: boolean;
  imageRequested?: boolean;
  cloudModel?: string;
  cloudEffort?: string;
  cloudOptionError?: string;
}

const helpFlags = new Set(['-h', '--help', '-help', '-helps']);
function isHelpToken(value: string | undefined) {
  return value !== undefined && helpFlags.has(value.toLowerCase().replace(/[—–－﹣]/gu, '-'));
}

/** Parse the command prefix only. WeChat target switches are opt-in on other transports. */
export function parseBridgeCommand(text: string, options: { weixin?: boolean } = {}): ParsedBridgeCommand | null {
  const input = text.trimStart();
  if (!input.startsWith('/')) return null;
  const tokens = [...input.slice(1).matchAll(/\S+/gu)];
  if (!tokens.length) return null;
  let index = 1;
  const next = () => tokens[index]?.[0];
  const key = () => next()?.toLowerCase();
  const typedName = tokens[0][0].toLowerCase();
  const def = getCommandDefinition(typedName);
  const variant = def?.targets.find(item => item.variant === typedName);
  let name = variant && options.weixin === false ? typedName : def?.name ?? typedName;
  const targetOption = options.weixin === false ? undefined : variant
    ?? def?.targets.find(item => item.name === key() || item.shortcut === key());
  let target: ParsedBridgeCommand['target'] = name === 'cloud' ? 'cloud' : null;
  let action: string | null = null;
  let selectedAction: BridgeCommandAction | undefined;
  if (targetOption) {
    target = targetOption.name === '--cloud' ? 'cloud' : 'local';
    name = targetOption.command;
    action = targetOption.action ?? null;
    selectedAction = getCommandAction(getCommandDefinition(name).actions, action);
    if (!variant) index++;
  } else if (def && name === def.name) {
    selectedAction = getCommandAction(def.actions, key());
    if (selectedAction) {
      action = selectedAction.preserveSpellings?.includes(key()) ? key() : selectedAction.name;
      index++;
    }
  }
  if (name === 'cloud' && action === 'local') target = 'local';

  const prefix: string[] = action ? [action] : [];
  let environmentId: string | null = null;
  let environmentError = false;
  let imageRequested = false;
  let cloudModel: string | undefined;
  let cloudEffort: string | undefined;
  let cloudOptionError: string | undefined;
  const seen = new Set<string>();
  while (selectedAction?.options) {
    const option = selectedAction.options.find(item => item.name === key() || item.shortcut === key());
    if (!option) {
      // Do not pass a misplaced selector (especially resume --model) to
      // the agent as a text prompt. Use -- for a literal flag example.
      const misplaced = /^(--(?:model|effort|env|image)|-[mrei])(?:=|$)/u.exec(key() ?? '');
      if (misplaced) cloudOptionError = misplaced[1];
      break;
    }
    index++;
    prefix.push(option.name);
    if (seen.has(option.name)) cloudOptionError = option.name;
    seen.add(option.name);
    if (option.name === '--image') {
      imageRequested = true;
      continue;
    }
    const value = next();
    if (!value || value.startsWith('-') || value.length > 256 || /[\u0000-\u001f\u007f]/u.test(value)) {
      if (option.name === '--env') environmentError = true;
      else cloudOptionError = option.name;
      break;
    }
    if (option.name === '--model') cloudModel = value;
    else if (option.name === '--effort') cloudEffort = value;
    else environmentId = value;
    prefix.push(value);
    index++;
  }
  let nestedAction: string | null = null;
  const nestedParameters: string[] = [];
  if (selectedAction?.children) {
    const offsets = selectedAction.childOffsets ?? [0];
    const lastOffset = Math.max(...offsets);
    for (let offset = 0; offset <= lastOffset; offset++) {
      const token = next();
      if (!token || token === '--' || isHelpToken(token)) break;
      const child = offsets.includes(offset) && getCommandAction(selectedAction.children, token.toLowerCase());
      if (child) {
        nestedAction = child.name;
        prefix.push(child.name);
        index++;
        break;
      }
      if (offset < lastOffset) {
        nestedParameters.push(token);
        prefix.push(token);
        index++;
      }
    }
  }

  const literal = next() === '--';
  if (literal) index++;
  const rest = tokens.slice(index);
  const helpIndex = rest.findIndex(t => isHelpToken(t[0]));
  const fixedArgs = selectedAction ? !selectedAction.acceptsText : def?.fixedArgs;
  const explicitTargets = selectedAction?.identifiersOrText && rest.slice(0, helpIndex)
    .every(t => /^(?:[0-9]+|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/iu.test(t[0]));
  const helpRequested = !literal && (helpIndex === 0 || (helpIndex > 0 && (fixedArgs || explicitTargets))
    || (name === 'cloud' && action === 'help'));
  // Strip the delimiter following the last command word. After a newline keep
  // indentation and blank lines, which may be part of code or instructions.
  const previous = tokens[index - 1];
  const remainder = tokens.length === index ? '' : input.slice(1 + previous.index + previous[0].length);
  const delimiter = /^[^\S\r\n]*(?:\r\n|\r|\n)|^[^\S\r\n]+/u.exec(remainder)?.[0] ?? '';
  const suffix = remainder.slice(delimiter.length);
  const argumentText = [...prefix, suffix].filter(Boolean).join(' ');
  const rawPrefix = targetOption && name !== 'cloud' ? [targetOption.name, ...prefix] : prefix;
  const rawHead = ['/' + name, ...rawPrefix, ...(literal ? ['--'] : [])].join(' ');
  const raw = suffix ? rawHead + delimiter + suffix : rawHead;
  return {
    name, raw, args: argumentText.match(/\S+/gu) ?? [], argumentText, action,
    bodyText: name === 'cloud' ? suffix : [...prefix.slice(action ? 1 : 0), suffix].filter(Boolean).join(' '),
    nestedAction, nestedParameters, tailText: suffix, target, helpRequested, literal, environmentId, environmentError,
    ...(imageRequested ? { imageRequested } : {}),
    ...(cloudModel ? { cloudModel } : {}),
    ...(cloudEffort ? { cloudEffort } : {}),
    ...(cloudOptionError ? { cloudOptionError } : {}),
  };
}
