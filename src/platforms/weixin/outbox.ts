import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { WeixinAccountStore } from './account_store.js';
import { defaultCodexBridgeStateDir, loadWeixinConfig } from './config.js';
import { WeixinDeliveryJournal } from './delivery_journal.js';
import { splitWeixinText } from './formatting.js';

function readBody(file: string) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 16_384) throw new Error('Expected a UTF-8 text file up to 16 KiB.');
  return new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
}

// This process never takes the service lock, creates a transport or dispatches commands.
export function runOutbox(command: 'notify' | 'outbox', args: string[], env = process.env) {
  const { values, tokens } = parseArgs({ args, strict: true, tokens: true, allowPositionals: false, options: {
    'state-dir': { type: 'string' }, account: { type: 'string' }, scope: { type: 'string' },
    title: { type: 'string' }, text: { type: 'string' }, file: { type: 'string' },
  } });
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (new Set(flags).size !== flags.length) throw new Error('Specify each option only once.');
  const { scope, title, text, file, account } = values;
  if ([account, scope, values['state-dir']].some(value => value !== undefined && !value.trim())) {
    throw new Error('Account, scope and state directory must not be empty.');
  }
  if (command === 'outbox' && [text, file, title].some(v => v !== undefined)) {
    throw new Error('Use weixin notify to submit a message.');
  }
  if (command === 'notify' && (text === undefined) === (file === undefined)) {
    throw new Error('Choose exactly one of --text or --file.');
  }
  const stateDir = path.resolve(values['state-dir'] ?? env.CODEXBRIDGE_STATE_DIR ?? defaultCodexBridgeStateDir());
  const accountStore = new WeixinAccountStore({ rootDir: path.join(stateDir, 'weixin', 'accounts') });
  const selected = account ?? env.WEIXIN_ACCOUNT_ID;
  if (selected && /[\\/\0]/u.test(selected)) throw new Error('Invalid bot account ID.');
  const config = loadWeixinConfig({ stateDir, accountStore, env: { ...env, WEIXIN_ACCOUNT_ID: selected } });
  const accountId = config.accountId;
  if (!accountId || !config.enabled) throw new Error('Select a signed-in bot with --account or WEIXIN_ACCOUNT_ID.');
  const journal = new WeixinDeliveryJournal(config.accountsDir, accountId);
  try {
    const peers = journal.notificationPeers();
    if (command === 'outbox') return { accountId, peers, notifications: journal.outbox(scope) };
    const body = (file === undefined ? text : readBody(file)).trim();
    const content = title?.trim() ? title.trim() + '\n' + body : body;
    if (!body || content.includes('\0') || Array.from(content).length > 4000) {
      throw new Error('Notifications require 1–4000 characters including the title.');
    }
    // Never infer a recipient from the most recent inbound message on a public bot.
    const saved = accountStore.loadAccount(accountId);
    const owner = saved?.token === config.token ? saved?.user_id : null;
    const trusted = config.dmPolicy === 'allowlist' && config.allowFrom.length === 1 ? config.allowFrom[0] : owner;
    const recipient = scope ?? (peers.length === 1 && peers[0] === trusted ? trusted : undefined);
    if (!recipient || !peers.includes(recipient)) {
      throw new Error('Choose a known DM with --scope. Send the bot a DM first, then check weixin outbox.');
    }
    if (config.dmPolicy === 'disabled' || (config.dmPolicy === 'allowlist' && !config.allowFrom.includes(recipient))) {
      throw new Error('The configured DM policy does not allow this recipient.');
    }
    const chunks = splitWeixinText(content, config.maxMessageLength);
    const id = journal.enqueueNotification(recipient, chunks);
    return { accountId, id, scope: recipient, state: 'pending' };
  } finally {
    journal.close();
  }
}
