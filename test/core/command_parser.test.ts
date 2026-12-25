import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBridgeCommand, parseSlashCommand } from '../../src/core/command_parser.js';
import { commandRegistry, getCommandDefinition, renderCommandShortcuts, validateCommandRegistry } from '../../src/core/command_registry.js';

test('the original token-only parser retains spelling and trim behavior', () => {
  assert.deepEqual(parseSlashCommand('  /AS -q  one\n two  '), {
    name: 'as', args: ['-q', 'one', 'two'], raw: '/AS -q  one\n two',
  });
  for (const text of ['', 'message', '/', ' /  ']) {
    assert.equal(parseSlashCommand(text), null);
    assert.equal(parseBridgeCommand(text), null);
  }
});

test('all 48 public commands have a real, unique shortcut and matching documentation', () => {
  assert.equal(commandRegistry.length, 48);
  for (const definition of commandRegistry) {
    for (const spelling of [definition.name, ...definition.aliases]) {
      assert.equal(getCommandDefinition('/' + spelling), definition);
      assert.equal(parseBridgeCommand('/' + spelling)?.name, definition.name);
    }
    assert.equal(parseBridgeCommand('/' + definition.shortcut + ' -h')?.helpRequested, true);
    assert.deepEqual(renderCommandShortcuts(definition.shortcut), renderCommandShortcuts(definition.name));
  }
  execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/update-weixin-command-guide.mjs', import.meta.url)), '--check']);
});

test('the registry rejects missing or colliding shortcuts, including nested and target keys', () => {
  const first = commandRegistry[0];
  const broken = { name: 'bad', shortcut: '-d', aliases: [] };
  assert.throws(() => validateCommandRegistry([{ ...first, shortcut: '' }]), /Missing/);
  assert.throws(() => validateCommandRegistry([...commandRegistry, first]), /duplicate/);
  assert.throws(() => validateCommandRegistry([{ ...first, aliases: [...first.aliases, 'nc'] }]), /duplicate/);
  assert.throws(() => validateCommandRegistry([{ ...first, actions: [{ ...broken, shortcut: '-c' }] }]), /duplicate/);
  assert.throws(() => validateCommandRegistry([{ ...first, actions: [{ ...broken, children: [broken, broken] }] }]), /duplicate/);
  assert.throws(() => validateCommandRegistry([{ ...first, actions: [{ ...broken, shortcut: '' }] }]), /Missing/);
});

test('each registered child shortcut resolves to its long form within the correct parent', () => {
  for (const definition of commandRegistry) {
    for (const action of definition.actions) {
      const long = '/' + definition.name + ' ' + action.name;
      const short = '/' + definition.shortcut + ' ' + action.shortcut;
      assert.deepEqual(parseBridgeCommand(short), parseBridgeCommand(long), short);
      for (const child of action.children ?? []) {
        for (const offset of action.childOffsets ?? [0]) {
          const position = offset ? ' 2 ' : ' ';
          assert.deepEqual(parseBridgeCommand(short + position + child.shortcut),
            parseBridgeCommand(long + position + child.name), short + position + child.shortcut);
        }
      }
    }
  }
  assert.deepEqual(parseBridgeCommand('/th pinned 1')?.args, ['pinned', '1']);
  assert.deepEqual(parseBridgeCommand('/th -p 1')?.args, ['pin', '1']);
  assert.deepEqual(parseBridgeCommand('/lo ls')?.args, ['list']);
  assert.deepEqual(parseBridgeCommand('/pg -al -d old')?.args, ['alias', 'clear', 'old']);
  assert.deepEqual(parseBridgeCommand('/ag -ok 3 -y done')?.args, ['confirm', '3', 'approve', 'done']);
  assert.deepEqual(parseBridgeCommand('/ag -r 3 -f')?.args, ['result', '3', 'file']);
});

test('cloud target options spare ordinary paths, text, unqualified numbers, and other transports', () => {
  assert.deepEqual(parseBridgeCommand('/nc'), parseBridgeCommand('/new --cloud'));
  assert.deepEqual(parseBridgeCommand('/n -c teach me'), parseBridgeCommand('/cloud new teach me'));
  for (const path of ['cloud', 'cloud report', './--cloud', '/tmp/a b', 'dir -c']) {
    const parsed = parseBridgeCommand('/new ' + path);
    assert.equal(parsed.name, 'new');
    assert.equal(parsed.bodyText, path);
  }
  for (const [short, canonical] of [['/th -c', '/cloud list'], ['/o -c 2', '/cloud open 2'],
    ['/st -c 2', '/cloud status 2'], ['/o -l', '/cloud local'], ['/n -c', '/cloud new']]) {
    assert.deepEqual(parseBridgeCommand(short), parseBridgeCommand(canonical));
  }
  assert.equal(parseBridgeCommand('/o 2').name, 'open');
  assert.equal(parseBridgeCommand('/n -c', { weixin: false }).bodyText, '-c');
  assert.equal(parseBridgeCommand('/nc', { weixin: false }).name, 'nc');
  for (const name of ['sp', 'rt']) {
    assert.equal(parseBridgeCommand('/' + name).target, null);
    const local = parseBridgeCommand('/' + name + ' -l');
    assert.equal(local.target, 'local');
    assert.deepEqual(local.args, []);
    assert.deepEqual(parseBridgeCommand(local.raw), local);
  }
  assert.ok(renderCommandShortcuts('new').some(line => line.includes('/nc')));
  assert.equal(renderCommandShortcuts('new', { weixin: false }).length, 1);
});

test('personal device login is distinct from host login across spellings and subcommands', () => {
  for (const [long, short] of [['', ''], ['status', '-s'], ['cancel', '-x'], ['logout', '-out']]) {
    const canonical = parseBridgeCommand(('/cloud login ' + long).trim());
    assert.equal(canonical.name, 'cloud');
    assert.equal(canonical.action, 'login');
    assert.equal(canonical.nestedAction, long || null);
    assert.equal(canonical.tailText, '');
    for (const prefix of ['/login --cloud ', '/lg -c ', '/cl -lg ']) {
      assert.deepEqual(parseBridgeCommand((prefix + short).trim()), canonical);
      assert.deepEqual(parseBridgeCommand((prefix + long).trim()), canonical);
    }
  }
  assert.ok(renderCommandShortcuts('login').includes('/login --cloud logout → /lg -c -out'));
  assert.equal(parseBridgeCommand('/lg').name, 'login');
  assert.equal(parseBridgeCommand('/lg -x').action, 'cancel');
  assert.equal(parseBridgeCommand('/lg -c', { weixin: false }).name, 'login');
  assert.equal(parseBridgeCommand('/lg -c -- logout').nestedAction, null);
});

test('Cloud directory pagination belongs to the Cloud list action', () => {
  for (const [direction, shortcut] of [['next', '-nx'], ['prev', '-pv']]) {
    const canonical = parseBridgeCommand('/cloud list ' + direction);
    assert.ok(renderCommandShortcuts('threads').includes('/threads --cloud ' + direction + ' → /th -c ' + shortcut));
    assert.equal(canonical.nestedAction, direction);
    assert.equal(canonical.tailText, '');
    for (const command of ['/th -c ' + shortcut, '/th -c ' + direction, '/cl -ls ' + shortcut]) {
      assert.deepEqual(parseBridgeCommand(command), canonical);
    }
    assert.equal(parseBridgeCommand('/' + shortcut.slice(1)).name, direction);
    assert.equal(parseBridgeCommand('/' + shortcut.slice(1)).target, null);
    assert.equal(parseBridgeCommand('/th -c -- ' + direction).nestedAction, null);
    assert.equal(parseBridgeCommand('/th -c ' + shortcut + ' extra').tailText, 'extra');
  }
});

test('option parsing ends at the first task word and preserves multiline and indented input', () => {
  const body = 'Explain --help and -c\n    保留   空格\n--env other\n';
  const options = parseBridgeCommand('/nc -e env1 ' + body);
  assert.equal(options.environmentId, 'env1');
  assert.equal(options.bodyText, body);
  assert.equal(options.helpRequested, false);
  assert.deepEqual(options, parseBridgeCommand('/cloud new --env env1 ' + body));
  for (const input of ['/as ' + body, '/u myalias ' + body, '/rv -i ' + body, '/ins -s ' + body]) {
    const parsed = parseBridgeCommand(input);
    assert.equal(parsed.helpRequested, false);
    assert.ok(parsed.argumentText.endsWith(body));
    assert.deepEqual(parseBridgeCommand(parsed.raw), parsed);
  }
  const indented = parseBridgeCommand('/ins -s\n    first\n      second');
  assert.equal(indented.bodyText, '    first\n      second');
  assert.deepEqual(parseBridgeCommand(indented.raw), indented);
  assert.equal(parseBridgeCommand('/rv —h').helpRequested, true);
  assert.equal(parseBridgeCommand('/nc --help').helpRequested, true);
});

test('the literal separator protects tasks starting with flags before and after environment selection', () => {
  for (const input of ['/nc -- --env env1 task', '/n -c -- --env env1 task']) {
    const parsed = parseBridgeCommand(input);
    assert.equal(parsed.environmentId, null);
    assert.equal(parsed.bodyText, '--env env1 task');
    assert.equal(parsed.literal, true);
    assert.deepEqual(parseBridgeCommand(parsed.raw), parsed);
  }
  const literal = parseBridgeCommand('/nc -e work -- --help\nsecond');
  assert.equal(literal.environmentId, 'work');
  assert.equal(literal.helpRequested, false);
  assert.equal(literal.bodyText, '--help\nsecond');
  assert.equal(parseBridgeCommand('/nc -e').environmentError, true);
  assert.equal(parseBridgeCommand('/nc -e -h').environmentError, true);
  assert.equal(parseBridgeCommand('/cloud new --env existing').bodyText, '');
  assert.equal(parseBridgeCommand('/ins -s -- -h abc').argumentText, 'set -h abc');
  assert.equal(parseBridgeCommand('/new -- --cloud').name, 'new');
  assert.deepEqual(parseBridgeCommand('/ag -ok -- -y 2').args, ['confirm', '-y', '2']);
});

test('help after fixed parameters stays side-effect free, free-text flag examples remain text', () => {
  for (const input of ['/perm full-access -h', '/al 1 --help', '/ag -d 5 -h', '/dl -r 5 -h', '/th -d 1 2 -h']) {
    assert.equal(parseBridgeCommand(input).helpRequested, true, input);
  }
  for (const input of ['/ag -a explain --help', '/rv -i explain --help', '/th -d names like --help', '/nc explain --help']) {
    assert.equal(parseBridgeCommand(input).helpRequested, false, input);
  }
});

test('the ten new short names and dedicated Cloud shortcut match the published design', () => {
  const names = {
    cl: 'cloud', dl: 'delivery', f: 'fast', cp: 'compact', gl: 'goal',
    mc: 'mcp', u: 'use', ag: 'agent', lo: 'log', ln: 'lang',
  };
  for (const [key, expected] of Object.entries(names)) assert.equal(getCommandDefinition(key)?.name, expected);
  assert.equal(getCommandDefinition('nc')?.name, 'new');
  assert.deepEqual(parseBridgeCommand('/nc sync').args, ['new', 'sync']);
  assert.ok(renderCommandShortcuts('cloud').some(line => line.includes('/nc -e <id>')));
});

test('confirmation consumes the optional target and decision before literal or multiline feedback', () => {
  const cases = [
    { text: '/ag -ok -- reject example', selector: [], decision: null, literal: true, reply: 'reject example' },
    { text: '/ag -ok 2 -- decline\n  example', selector: ['2'], decision: null, literal: true, reply: 'decline\n  example' },
    { text: '/ag -ok 2 -y first\n  second', selector: ['2'], decision: 'approve', literal: false, reply: 'first\n  second' },
    { text: '/ag -ok -n -- reject example', selector: [], decision: 'reject', literal: true, reply: 'reject example' },
    { text: '/agent confirm 2 驳回 first\n  second', selector: ['2'], decision: 'reject', literal: false, reply: 'first\n  second' },
    { text: '/ag -ok 2 first\n  second', selector: ['2'], decision: null, literal: false, reply: 'first\n  second' },
    { text: '/ag -ok 2', selector: ['2'], decision: null, literal: false, reply: '' },
  ];
  for (const example of cases) {
    const parsed = parseBridgeCommand(example.text);
    assert.equal(parsed.nestedAction, example.decision);
    assert.deepEqual(parsed.nestedParameters, example.selector);
    assert.equal(parsed.literal, example.literal);
    assert.equal(parsed.tailText, example.reply);
    assert.equal(parsed.helpRequested, false);
    assert.deepEqual(parseBridgeCommand(parsed.raw), parsed);
  }
});

test('a literal in nested commands suppresses result export and plugin alias actions', () => {
  for (const [input, selector, literalText] of [
    ['/ag -r 2 -- -f', '2', '-f'], ['/ag -r 2 -- file', '2', 'file'],
    ['/pg -al -- clear example', '', 'clear example'], ['/pg -al -- -ok', '', '-ok'],
  ]) {
    const parsed = parseBridgeCommand(input);
    assert.equal(parsed.nestedAction, null);
    assert.deepEqual(parsed.nestedParameters, selector ? [selector] : []);
    assert.equal(parsed.tailText, literalText);
    assert.equal(parsed.literal, true);
    assert.deepEqual(parseBridgeCommand(parsed.raw), parsed);
  }
  assert.equal(parseBridgeCommand('/ag -r 2 file').nestedAction, 'file');
  assert.equal(parseBridgeCommand('/pg -al clear example').nestedAction, 'clear');
  assert.equal(parseBridgeCommand('/pg -al confirm').nestedAction, 'confirm');
});
