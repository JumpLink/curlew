/**
 * Blocked senders (schema v34).
 *
 * A table of its own, keyed by the chat's remote id as the backend wrote it (for SMS the
 * normalised number, `name:<name>` for a named sender): it must outlive the conversation row,
 * which a rebuild or a deletion may replace, and a block set before the next text arrives has no
 * conversation to hang on.
 *
 * The delivery engine reads the set on every batch it writes and stores a blocked sender's text as
 * already read. The text is kept, nothing counts it as unread and the daemon's notice planner
 * only announces unread messages, so a blocked sender is silent without being lost. There is no
 * archive to put the text in yet (roadmap step 10), and "read" is the least invasive stand-in:
 * the conversation stays where it is in the list and can be unblocked from its row.
 */

import { appendChanges } from './changes.ts';
import type { IndexDatabase } from './db.ts';
import { withTransaction } from './db.ts';

export interface BlockedSender {
  backend: string;
  accountId: string;
  /** The chat's remote id. */
  remoteId: string;
  blockedAt: string;
  /** The conversation's title when the index has one. */
  title: string | null;
  conversationId: string | null;
}

/** The remote ids blocked on one account. */
export function loadBlockedIds(db: IndexDatabase, backend: string, accountId: string): Set<string> {
  const rows = db
    .prepare('SELECT remote_id FROM blocked_senders WHERE backend = ? AND account_id = ?')
    .all(backend, accountId) as Array<Record<string, unknown>>;
  return new Set(rows.map((r) => String(r.remote_id)));
}

/** The conversations whose sender is blocked, for the list's flag. */
export function loadBlockedConversationIds(db: IndexDatabase): Set<string> {
  const rows = db
    .prepare(
      `SELECT c.conversation_id FROM chat_cursors c
         JOIN blocked_senders b
           ON b.backend = c.backend AND b.account_id = c.account_id AND b.remote_id = c.chat_id`,
    )
    .all() as Array<Record<string, unknown>>;
  return new Set(rows.map((r) => String(r.conversation_id)));
}

export function isBlocked(db: IndexDatabase, backend: string, accountId: string, remoteId: string): boolean {
  return (
    db
      .prepare('SELECT 1 AS one FROM blocked_senders WHERE backend = ? AND account_id = ? AND remote_id = ?')
      .get(backend, accountId, remoteId) !== undefined
  );
}

function journal(db: IndexDatabase, backend: string, accountId: string, conversationId: string | null): void {
  appendChanges(db, [{ kind: 'conversations', backend, accountId, conversationId }]);
}

/** Block a sender by its chat remote id. Idempotent. */
export function blockSender(
  db: IndexDatabase,
  backend: string,
  accountId: string,
  remoteId: string,
  now: Date = new Date(),
): void {
  withTransaction(db, () => {
    db.prepare('INSERT OR IGNORE INTO blocked_senders (backend, account_id, remote_id, blocked_at) VALUES (?, ?, ?, ?)').run(
      backend,
      accountId,
      remoteId,
      now.toISOString(),
    );
    journal(db, backend, accountId, null);
  });
}

/** Unblock a sender. Texts that arrived while it was blocked stay read; the next one is handled as usual. */
export function unblockSender(db: IndexDatabase, backend: string, accountId: string, remoteId: string): void {
  withTransaction(db, () => {
    db.prepare('DELETE FROM blocked_senders WHERE backend = ? AND account_id = ? AND remote_id = ?').run(
      backend,
      accountId,
      remoteId,
    );
    journal(db, backend, accountId, null);
  });
}

function chatOf(
  db: IndexDatabase,
  conversationId: string,
): { backend: string; accountId: string; remoteId: string } | null {
  const row = db
    .prepare('SELECT backend, account_id, chat_id FROM chat_cursors WHERE conversation_id = ?')
    .get(conversationId) as Record<string, unknown> | undefined;
  return row === undefined
    ? null
    : { backend: String(row.backend), accountId: String(row.account_id), remoteId: String(row.chat_id) };
}

/**
 * Block or unblock the sender behind a conversation. False for a conversation that is not a chat
 * of the index (a mail thread has no sender to block here).
 */
export function setConversationBlocked(db: IndexDatabase, conversationId: string, blocked: boolean): boolean {
  const chat = chatOf(db, conversationId);
  if (chat === null) return false;
  if (blocked) blockSender(db, chat.backend, chat.accountId, chat.remoteId);
  else unblockSender(db, chat.backend, chat.accountId, chat.remoteId);
  return true;
}

/** Every blocked sender, newest block first. */
export function listBlockedSenders(db: IndexDatabase): BlockedSender[] {
  const rows = db
    .prepare(
      `SELECT b.backend, b.account_id, b.remote_id, b.blocked_at, c.conversation_id, v.title
         FROM blocked_senders b
         LEFT JOIN chat_cursors c
           ON c.backend = b.backend AND c.account_id = b.account_id AND c.chat_id = b.remote_id
         LEFT JOIN conversations v ON v.id = c.conversation_id
        ORDER BY b.blocked_at DESC, b.remote_id`,
    )
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    backend: String(r.backend),
    accountId: String(r.account_id),
    remoteId: String(r.remote_id),
    blockedAt: String(r.blocked_at),
    title: r.title === null || r.title === undefined ? null : String(r.title),
    conversationId: r.conversation_id === null || r.conversation_id === undefined ? null : String(r.conversation_id),
  }));
}
