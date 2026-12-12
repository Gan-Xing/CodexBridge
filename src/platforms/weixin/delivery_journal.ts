import { createI18n } from '../../i18n/index.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { InboundTextEvent } from '../../types/platform.js';

export interface TextChunk {
  clientId: string;
  text: string;
  state: 'pending' | 'sending' | 'unknown' | 'sent';
  receipt?: string;
}

interface Reply {
  id: number;
  scope: string;
  chunks: TextChunk[];
}

export function inboundJournalKey(event: InboundTextEvent): string | undefined {
  const key = event.metadata?.weixinDeliveryKey;
  return typeof key === 'string' ? key : undefined;
}

export class WeixinDeliveryJournal {
  private db: DatabaseSync;
  private lastPrunedAt = 0;

  constructor(accountsDir: string, accountId: string) {
    const dir = path.resolve(accountsDir, '..', 'deliveries', createHash('sha256').update(accountId).digest('hex'));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(dir, 'journal.sqlite'));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;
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

  close() { this.db.close(); }

  // Only the service holding the account's serve lock calls this at startup.
  recover() {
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
    this.db.prepare("DELETE FROM replies WHERE state='sent' AND updated < ? AND id < (SELECT MAX(id) FROM replies)").run(cutoff);
    this.db.prepare("DELETE FROM inbound WHERE state='done' AND updated < ? AND key NOT IN (SELECT inbound_key FROM replies)").run(cutoff);
    this.lastPrunedAt = now;
  }

  receive(events: InboundTextEvent[], cursor: string | null) {
    this.prune(Date.now());
    if (!events.length) return;
    const add = this.db.prepare("INSERT OR IGNORE INTO inbound VALUES (?, ?, ?, 'received', ?)");
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [index, event] of events.entries()) {
        const weixin = event.metadata?.weixin as { messageId?: string } | undefined;
        const identity = weixin?.messageId ? ['id', weixin.messageId] : ['batch', cursor, index, event.text];
        const key = createHash('sha256').update(JSON.stringify([event.externalScopeId, identity])).digest('hex');
        const stored = { ...event, metadata: { ...event.metadata, weixinDeliveryKey: key } };
        add.run(key, event.externalScopeId, JSON.stringify(stored), Date.now());
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  received(): InboundTextEvent[] {
    return this.db.prepare("SELECT event FROM inbound WHERE state='received' ORDER BY rowid")
      .all().map(row => JSON.parse(String(row.event)));
  }

  begin(key: string) {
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

  due(): number[] {
    return this.db.prepare("SELECT id FROM replies WHERE state='pending' AND next_attempt <= ? ORDER BY id LIMIT 32")
      .all(Date.now()).map(row => Number(row.id));
  }

  read(id: number): Reply {
    return decodeReply(this.db.prepare('SELECT * FROM replies WHERE id=?').get(id));
  }

  save(reply: Reply, state: string, delay = 0) {
    this.db.prepare('UPDATE replies SET chunks=?, state=?, next_attempt=?, updated=? WHERE id=?')
      .run(JSON.stringify(reply.chunks), state, Date.now() + delay, Date.now(), reply.id);
  }

  status(scope: string, i18n = createI18n()): string {
    const pending = this.db.prepare("SELECT id, state, chunks, updated FROM replies WHERE scope=? AND state!='sent' ORDER BY id LIMIT 20").all(scope);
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
  return { id: Number(row.id), scope: String(row.scope), chunks: JSON.parse(String(row.chunks)) };
}
