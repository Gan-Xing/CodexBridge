import { createI18n } from '../../i18n/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { weixinDirectMessageSender } from './direct_message.js';
import { DatabaseSync } from 'node:sqlite';
import type { InboundTextEvent } from '../../types/platform.js';

export interface TextChunk {
  clientId: string;
  text: string;
  state: 'pending' | 'sending' | 'unknown' | 'sent';
  receipt?: string;
  rejections?: number;
}

interface Reply {
  id: number;
  scope: string;
  notification: boolean;
  chunks: TextChunk[];
}

export function inboundJournalKey(event: InboundTextEvent): string | undefined {
  const key = event.metadata?.weixinDeliveryKey;
  return typeof key === 'string' ? key : undefined;
}

export interface GoalWatch {
  id: string;
  profile: string;
  thread: string;
  scope: string;
  locale: string;
  signature: string;
}

export class WeixinDeliveryJournal {
  private db: DatabaseSync;
  private lastPrunedAt = 0;
  // Keep object identity for process-local voice loaders and image cleanup.
  // Recovery has only the sanitized database copy, never CDN credentials.
  private readonly liveMedia = new Map<string, InboundTextEvent>();

  constructor(accountsDir: string, readonly accountId: string) {
    const dir = path.resolve(accountsDir, '..', 'deliveries', createHash('sha256').update(accountId).digest('hex'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'journal.sqlite');
    this.db = new DatabaseSync(file);
    if (process.platform !== 'win32') chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS notification_peers (scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS goal_watches (
        id TEXT UNIQUE NOT NULL, profile TEXT NOT NULL, thread TEXT NOT NULL,
        scope TEXT NOT NULL, locale TEXT NOT NULL, signature TEXT NOT NULL,
        PRIMARY KEY (profile, thread)
      );
      CREATE TABLE IF NOT EXISTS inbound (
        key TEXT PRIMARY KEY, scope TEXT NOT NULL, event TEXT, state TEXT NOT NULL,
        updated INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS replies (
        id INTEGER PRIMARY KEY, inbound_key TEXT NOT NULL, part TEXT NOT NULL, scope TEXT NOT NULL,
        chunks TEXT NOT NULL, state TEXT NOT NULL, next_attempt INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL, UNIQUE(inbound_key, part)
      );
      CREATE INDEX IF NOT EXISTS replies_due ON replies(state, next_attempt);
    `);
  }

  close() { this.liveMedia.clear(); this.db.close(); }

  // Only the service holding the account's serve lock calls this at startup.
  recover() {
    // Interactive questions cannot survive the loss of their app-server connection.
    this.db.exec(`UPDATE replies SET state='failed', chunks='[]'
      WHERE part GLOB 'question:*' AND state NOT IN ('sent','failed')`);
    this.db.exec(`UPDATE inbound SET state=CASE state WHEN 'media_pending' THEN 'media_interrupted' ELSE 'interrupted' END,
      event=NULL WHERE state IN ('working','media_pending')`);
    for (const row of this.db.prepare("SELECT * FROM replies WHERE state='sending'").all()) {
      const reply = decodeReply(row);
      for (const chunk of reply.chunks) if (chunk.state === 'sending') chunk.state = 'unknown';
      this.save(reply, 'unknown');
    }
    this.prune(Date.now());
  }

  private prune(now: number) {
    if (now - this.lastPrunedAt < 86400_000) return;
    const cutoff = now - 30 * 86400_000;
    // The highest row keeps SQLite's next reply number monotonic even when all old replies expire.
    this.db.prepare("DELETE FROM replies WHERE state IN ('sent','failed') AND updated < ? AND id < (SELECT MAX(id) FROM replies)").run(cutoff);
    this.db.prepare("DELETE FROM inbound WHERE state='done' AND updated < ? AND key NOT IN (SELECT inbound_key FROM replies)").run(cutoff);
    this.lastPrunedAt = now;
  }

  receive(events: InboundTextEvent[], cursor: string | null) {
    this.prune(Date.now());
    const refreshed = new Set<string>();
    if (!events.length) return refreshed;
    const add = this.db.prepare("INSERT OR IGNORE INTO inbound VALUES (?, ?, ?, 'received', ?)");
    const live = new Map<string, InboundTextEvent>();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [index, event] of events.entries()) {
        const weixin = event.metadata?.weixin as { messageId?: string; contextTokenPresent?: boolean } | undefined;
        const identity = weixin?.messageId ? ['id', weixin.messageId] : ['batch', cursor, index, event.text];
        const key = createHash('sha256').update(JSON.stringify([event.externalScopeId, identity])).digest('hex');
        const stored = { ...event, metadata: { ...event.metadata, weixinDeliveryKey: key } };
        const inserted = add.run(key, event.externalScopeId, JSON.stringify(stored), Date.now());
        if (inserted.changes && (event.attachments?.length || (weixin as {voice?: string})?.voice === 'pending')) {
          live.set(key, stored);
        }
        const peer = weixinDirectMessageSender(stored);
        if (inserted.changes && peer && weixin?.contextTokenPresent) {
          this.db.prepare('INSERT OR IGNORE INTO notification_peers VALUES (?)').run(peer);
          const resumed = this.db.prepare(`UPDATE replies SET state='pending', next_attempt=0, updated=?
            WHERE scope=? AND part='notify' AND state='waiting'`).run(Date.now(), peer);
          if (resumed.changes) refreshed.add(peer);
        }
      }
      this.db.exec('COMMIT');
      for (const [key, event] of live) this.liveMedia.set(key, event);
      return refreshed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  received(): InboundTextEvent[] {
    return this.db.prepare("SELECT key,event FROM inbound WHERE state='received' ORDER BY rowid")
      .all().map(row => this.liveMedia.get(String(row.key)) ?? JSON.parse(String(row.event)));
  }

  begin(key: string) {
    this.liveMedia.delete(key);
    return this.db.prepare("UPDATE inbound SET state='working', updated=? WHERE key=? AND state='received'")
      .run(Date.now(), key).changes === 1;
  }

  mediaPending(key: string, pending: boolean) {
    this.db.prepare("UPDATE inbound SET state=?, updated=? WHERE key=? AND state IN ('working','media_pending')")
      .run(pending ? 'media_pending' : 'working', Date.now(), key);
  }

  finish(key: string, interrupted = false) {
    this.db.prepare(`UPDATE inbound SET state=CASE state WHEN 'media_pending' THEN 'media_interrupted' ELSE ? END,
      event=NULL, updated=? WHERE key=? AND state IN ('working','media_pending')`)
      .run(interrupted ? 'interrupted' : 'done', Date.now(), key);
  }

  enqueue(key: string, part: string, scope: string, texts: string[]): number {
    const chunks: TextChunk[] = texts.map(text => ({ text, clientId: 'codexbridge-weixin-' + randomUUID(), state: 'pending' }));
    this.db.prepare("INSERT OR IGNORE INTO replies(inbound_key,part,scope,chunks,state,updated) VALUES(?,?,?,?, 'pending', ?)")
      .run(key, part, scope, JSON.stringify(chunks), Date.now());
    return Number(this.db.prepare('SELECT id FROM replies WHERE inbound_key=? AND part=?').get(key, part).id);
  }

  notificationPeers(): string[] {
    return this.db.prepare('SELECT scope FROM notification_peers ORDER BY scope').all().map(row => String(row.scope));
  }

  watchGoal({ profile, thread, scope, locale, signature }: Omit<GoalWatch, 'id'>) {
    this.db.prepare('INSERT OR REPLACE INTO goal_watches (id,profile,thread,scope,locale,signature) VALUES (?,?,?,?,?,?)')
      .run(randomUUID(), profile, thread, scope, locale, signature);
  }

  goalWatches(): GoalWatch[] {
    return this.db.prepare('SELECT * FROM goal_watches').all().map(row => ({
      id: String(row.id), profile: String(row.profile), thread: String(row.thread),
      scope: String(row.scope), locale: String(row.locale), signature: String(row.signature),
    }));
  }

  forgetGoal(profile: string, thread: string) {
    this.db.prepare('DELETE FROM goal_watches WHERE profile=? AND thread=?').run(profile, thread);
  }

  // A stale read cannot remove a later activation. Both the receipt and the
  // removal must survive a crash together, with the original DM as recipient.
  settleGoal(watch: GoalWatch, message?: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const deleted = this.db.prepare('DELETE FROM goal_watches WHERE id=? AND scope=?').run(watch.id, watch.scope);
      if (deleted.changes && message) this.enqueue('goal:' + watch.id, 'notify', watch.scope, [message]);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  expireQuestion(key: string, part: string) {
    if (!part.startsWith('question:')) return;
    this.db.prepare(`UPDATE replies SET state='failed', chunks='[]', updated=?
      WHERE inbound_key=? AND part=? AND state NOT IN ('sent','failed')`).run(Date.now(), key, part);
  }

  enqueueNotification(scope: string, texts: string[]): number {
    if (!texts.length || !this.notificationPeers().includes(scope)) throw new Error('Unknown DM or empty notification.');
    return this.enqueue('notify:' + randomUUID(), 'notify', scope, texts);
  }

  outbox(scope?: string) {
    return this.db.prepare(`SELECT id, scope, state, updated FROM replies WHERE part='notify'
      AND (? IS NULL OR scope=?) ORDER BY id DESC LIMIT 100`).all(scope ?? null, scope ?? null)
      .map(row => ({ id: Number(row.id), scope: String(row.scope),
        state: row.state === 'sent' ? 'delivered' : String(row.state), updatedAt: new Date(Number(row.updated)).toISOString() }));
  }

  isNotificationDue(id: number): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM replies WHERE id=? AND part='notify'
      AND state='pending' AND next_attempt <= ?`).get(id, Date.now()));
  }

  dueNotifications(scope?: string) {
    return this.db.prepare(`SELECT id FROM replies WHERE part='notify' AND state='pending'
      AND next_attempt <= ? AND (? IS NULL OR scope=?) ORDER BY id LIMIT 32`)
      .all(Date.now(), scope ?? null, scope ?? null).map(row => Number(row.id));
  }

  due(): number[] {
    return this.db.prepare("SELECT id FROM replies WHERE part!='notify' AND state='pending' AND next_attempt <= ? ORDER BY id LIMIT 32")
      .all(Date.now()).map(row => Number(row.id));
  }

  read(id: number): Reply {
    return decodeReply(this.db.prepare('SELECT * FROM replies WHERE id=?').get(id));
  }

  isSending(id: number) {
    return Boolean(this.db.prepare("SELECT 1 FROM replies WHERE id=? AND state='sending'").get(id));
  }

  save(reply: Reply, state: string, delay = 0) {
    // An in-flight network result must not resurrect an expired question.
    return this.db.prepare("UPDATE replies SET chunks=?, state=?, next_attempt=?, updated=? WHERE id=? AND state!='failed'")
      .run(JSON.stringify(reply.chunks), state, Date.now() + delay, Date.now(), reply.id).changes > 0;
  }

  status(scope: string, i18n = createI18n()): string {
    const pending = this.db.prepare("SELECT id, state, chunks, updated FROM replies WHERE scope=? AND state NOT IN ('sent','failed') ORDER BY id LIMIT 20").all(scope);
    const interrupted = this.db.prepare(`SELECT key, updated, state FROM inbound WHERE scope=? AND state IN ('interrupted','media_interrupted') ORDER BY updated DESC LIMIT 10`).all(scope);
    const lines = pending.map(row => {
      const chunks: TextChunk[] = JSON.parse(String(row.chunks));
      const index = chunks.findIndex(chunk => chunk.state !== 'sent');
      return `#${row.id} ${i18n.t('weixin.delivery.' + row.state)} (${index + 1}/${chunks.length}, ${new Date(Number(row.updated)).toISOString()})`;
    });
    for (const row of interrupted) {
      lines.push(i18n.t(row.state === 'media_interrupted' ? 'weixin.delivery.mediaInterrupted' : 'weixin.delivery.interrupted', {
        ref: String(row.key).slice(0, 12), time: new Date(Number(row.updated)).toISOString(),
      }));
    }
    if (pending.some(row => row.state === 'unknown')) lines.push(i18n.t('weixin.delivery.actions'));
    return lines.join('\n') || i18n.t('weixin.delivery.empty');
  }

  dismiss(scope: string, prefix: string) {
    if (!/^[0-9a-f]{12}$/.test(prefix)) return false;
    const rows = this.db.prepare("SELECT key FROM inbound WHERE state IN ('interrupted','media_interrupted') AND scope=? AND key LIKE ?").all(scope, prefix + '%');
    if (rows.length !== 1) return false;
    this.db.prepare("UPDATE inbound SET state='done', event=NULL, updated=? WHERE key=?").run(Date.now(), rows[0].key);
    return true;
  }

  resolve(scope: string, id: number, received: boolean): boolean {
    const row = this.db.prepare("SELECT * FROM replies WHERE scope=? AND id=? AND state='unknown'").get(scope, id);
    if (!row) return false;
    const reply = decodeReply(row);
    const chunk = reply.chunks.find(item => item.state === 'unknown');
    if (!chunk) return false;
    chunk.state = received ? 'sent' : 'pending';
    if (received) chunk.text = '';
    this.save(reply, reply.chunks.every(item => item.state === 'sent') ? 'sent' : 'pending');
    return true;
  }
}

function decodeReply(row: Record<string, unknown>): Reply {
  return { id: Number(row.id), notification: row.part === 'notify', scope: String(row.scope), chunks: JSON.parse(String(row.chunks)) };
}
