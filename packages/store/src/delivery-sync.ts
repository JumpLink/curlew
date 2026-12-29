/**
 * The delivery sync engine — the `delivery` driver's counterpart of `syncChats`.
 *
 * Model (delivery only, ADR 0001 §2): the network pushes every message once and forgets it as
 * soon as this device acknowledged it. There is no history to walk and nothing to re-fetch, so
 * what this engine writes is the ONLY copy — the rows it owns are `state` in the backup sense,
 * not `derived` like the rest of the index.
 *
 * Driven entirely through the `DeliveryBackend` port, so it runs on Node against a fake backend
 * and `:memory:`. It never names a network. The same function serves `curlew sync` (mode
 * `catch-up`: receive the backlog, then stop) and a later daemon (mode `follow`: keep going).
 *
 * The rows are the chat tables `syncChats` writes (`conversation_messages`, `chat_peers`,
 * `chat_members`, `chat_cursors`), so conversations, participants, the address-book link and
 * every read path treat a delivered chat exactly like an archived one. `last_seq` in the cursor
 * is the newest message's sequence; the read markers stay null — read state arrives as events.
 *
 * Every batch is written in ONE transaction before the next one is asked for: the server has
 * already forgotten those messages. A batch costs a fixed handful of statements plus its
 * multi-row inserts, never one statement per message — for speed (see `insertMany` in `db.ts`).
 * Edits of stored messages are the one per-item statement: they are rare.
 */

import { abortableSleep, mentionsToJson } from '@curlew/protocol';
import type {
  DeliveryBackend,
  DeliveryEvent,
  DeliveryMode,
  DeliveryOutcome,
  DeliverySession,
  ParticipantAddress,
} from '@curlew/protocol';
import { appendChanges, appendChangesTransaction } from './changes.ts';
import { loadBlockedIds } from './blocked.ts';
import { applyRemoteFavourite, applyRemoteMute } from './chat-flags.ts';
import { chatConversationId, classifyChatMessage, LOCAL_ECHO_PREFIX } from './chat-sync.ts';
import { adoptEchoAttachments } from './echo-attachments.ts';
import { conversationTotalsSql } from './conversation-totals.ts';
import type { IndexDatabase } from './db.ts';
import { fillSearchKeys } from './search-key-fill.ts';
import { IN_CHUNK, insertMany, placeholders, runIn, type SqlValue, withTransaction } from './db.ts';
import {
  type AccountState,
  DeliveryBatch,
  deliveredMessageId,
  type KnownChat,
  type KnownPeer,
  type PendingMessage,
} from './delivery-batch.ts';
import { upsertAccount } from './index-store.ts';
import {
  LEASE_HEARTBEAT_MS,
  type LeaseTake,
  refreshReceiveLease,
  releaseReceiveLease,
  takeReceiveLease,
} from './receive-lease.ts';
import { num, parseParticipantAddresses, str } from './row.ts';
import { moveThumbnail, sweepThumbnails, sweepThumbnailsOf } from './thumbnails.ts';

export { deliveredMessageId };

export interface DeliverySyncOptions {
  /** Restrict to one account; omit for all. */
  accountId?: string;
  /** `catch-up` (the default) stops once the backlog is in; `follow` runs until the session closes. */
  mode?: DeliveryMode;
  /**
   * Stop the run. Each account's session is closed, so `nextBatch()` resolves `null` and its loop
   * ends **normally** — what was written stays written, and a stopped daemon is not an error.
   */
  signal?: AbortSignal;
  /**
   * Who holds the receive lease in `follow` mode (ADR 0002 §4) — the pid by default. Two delivery
   * devices on one account each acknowledge half the messages, so this is the lock between a
   * daemon and a `sync`; it is a lease, so a crashed holder expires without a cleanup.
   */
  holder?: string;
  /** How often the lease is refreshed. Short only in tests. */
  leaseIntervalMs?: number;
  /** Clock, injected so tests are deterministic. */
  now?: () => Date;
  /** How long to wait before a reconnect, injected so a backoff costs no wall clock in a test. */
  sleep?: (ms: number) => Promise<void>;
  /** Every state change, for a log line. Never carries content — only names, counts and timings. */
  onProgress?: (event: DeliveryProgress) => void;
  /** Apply the mute a network reports to the local flag (`ui.syncChatFlags`). Default true. */
  applyChatFlags?: boolean;
  /**
   * The live session of one account, handed over as soon as it is connected and withdrawn with
   * `null` when it is gone — a reconnect is a `null` and then the new one. For a caller that must
   * reach the open connection rather than the index: `curlew daemon` sends on it, because a
   * `sendSharesReceiveState` backend cannot be sent on from anywhere else while it is receiving
   * (ADR 0004, amendment 2026-10-30, daemon send).
   *
   * The engine itself does nothing with the session beyond receiving: it is handed out, never
   * closed by the callee, and `@curlew/store` still imports no backend — `DeliverySession` is a
   * protocol type.
   */
  onSession?: (account: { backend: string; accountId: string }, session: DeliverySession | null) => void;
}

/**
 * One state change of a follow-mode account, for a caller that logs. Never message text, chat
 * titles, peer names or numbers: the index holds other people's words and a log line is a file
 * that gets copied around (ADR 0002 §6).
 */
export type DeliveryProgress =
  | { backend: string; accountId: string; type: 'connected' }
  | {
      backend: string;
      accountId: string;
      type: 'batch';
      /** Batches written so far, and what the last one changed. */
      batches: number;
      added: number;
      edited: number;
      removed: number;
    }
  /**
   * A session ended and will be retried. `reason` is the failure's name and code — never its
   * message, which a network library may have filled with a JID or a number — or null when the
   * session ended without one.
   */
  | {
      backend: string;
      accountId: string;
      type: 'reconnect';
      delayMs: number;
      attempt: number;
      reason: string | null;
    }
  | { backend: string; accountId: string; type: 'logged-out'; error: string | null }
  /** A bounded run left the account to the holder and will not receive it. */
  | { backend: string; accountId: string; type: 'lease-held'; holder: string }
  /** The index was busy, so no lease could be taken and no holder is known. */
  | { backend: string; accountId: string; type: 'lease-busy' }
  /** A follow run is waiting its turn for the account; `holder` is null when nobody is known. */
  | { backend: string; accountId: string; type: 'lease-waiting'; holder: string | null }
  | { backend: string; accountId: string; type: 'lease-lost' }
  /**
   * The lease could not be refreshed twice in a row (the index was busy), so the account stopped
   * before its lease could look stale — and takes it again through the wait-for-lease path.
   */
  | { backend: string; accountId: string; type: 'lease-unrefreshable' }
  | { backend: string; accountId: string; type: 'stopped'; reason: 'aborted' | 'logged-out' };

/** The first wait after a dropped session, and its ceiling. Both are the daemon's, not the port's. */
export const RECONNECT_FIRST_MS = 5_000;
export const RECONNECT_CAP_MS = 5 * 60_000;
/**
 * A session that stayed up this long was a working connection, so the next drop starts the backoff
 * over. Measured against the cap instead, a link that drops every few minutes (a flaky network,
 * Signal's server) climbed to a minute and more of waiting, and a send that arrived in that
 * window was refused for it.
 */
export const RECONNECT_HEALTHY_MS = 30_000;
/** How much of a session's own error text a reconnect line carries. */
const REASON_MAX = 120;

export interface DeliveryAccountSyncResult {
  backend: string;
  accountId: string;
  /** Batches received and written. */
  batches: number;
  /** Messages written. */
  added: number;
  /** Stored messages whose text changed. */
  edited: number;
  /** Messages and chats deleted on the network (or on the user's other device) and removed here. */
  removed: number;
  /** True when the session saw the backlog end; false when it stopped waiting for it. */
  caughtUp: boolean;
  /** An error that stopped the account (connect, a dropped session, a failed write). */
  error: string | null;
  /**
   * The network no longer knows this device (logged out, unlinked) — terminal, so a follow-mode
   * caller stops the account rather than reconnecting (`DeliveryOutcome.loggedOut`).
   */
  loggedOut?: boolean;
  /**
   * The account is being received by another holder (a running daemon, on `sync`): this run left
   * it alone, and that is a success — nothing failed, the messages are arriving. A real holder
   * only: "the index is busy" is `indexBusy` below, never a made-up name.
   */
  heldBy?: string;
  /**
   * The lease could not be taken because the index was busy (another writer mid-transaction). The
   * account was NOT received, and nobody is known to be receiving it either — its own state, not
   * a holder.
   */
  indexBusy?: true;
  /** Received but not mapped; kept raw by the backend for a later version (`DeliveryOutcome.setAside`). */
  setAside?: number;
  /** Received but not decryptable (`DeliveryOutcome.undecryptable`). */
  undecryptable?: number;
  /**
   * Received, acknowledged, and not written — by reason (`DeliveryOutcome.skipped`).
   *
   * The one number that separates "nothing arrived" from "it arrived and was dropped": a sync
   * that shows `added: 0` and an empty map never received anything, and one with entries in it
   * lost messages the network will not resend.
   */
  skipped?: Record<string, number>;
}

export interface DeliverySyncResult {
  accounts: DeliveryAccountSyncResult[];
  added: number;
  removed: number;
  errors: number;
  /** True when EVERY account failed — the only case that is an error overall. */
  failed: boolean;
}

function loadState(db: IndexDatabase, backend: string, accountId: string): AccountState {
  const chatRows = db
    .prepare(
      `SELECT c.chat_id, c.kind, c.last_seq, v.title FROM chat_cursors c
         LEFT JOIN conversations v ON v.id = c.conversation_id
        WHERE c.backend = ? AND c.account_id = ?`,
    )
    .all(backend, accountId) as Array<Record<string, unknown>>;
  const peerRows = db
    .prepare(
      'SELECT peer_id, display_name, addresses_json, is_bot FROM chat_peers WHERE backend = ? AND account_id = ?',
    )
    .all(backend, accountId) as Array<Record<string, unknown>>;
  return {
    chats: new Map(
      chatRows.map((r) => [
        String(r.chat_id),
        { kind: String(r.kind) as KnownChat['kind'], title: str(r.title), lastSeq: num(r.last_seq) },
      ]),
    ),
    peers: new Map(
      peerRows.map((r) => [
        String(r.peer_id),
        {
          displayName: str(r.display_name),
          addresses: parseParticipantAddresses(r.addresses_json),
          bot: Number(r.is_bot) === 1,
        },
      ]),
    ),
  };
}


/**
 * The delivered copy of a message curlew sent replaces the local echo written at send time.
 *
 * Matched on the sender-given id the mapper put on the message, which is the id the send path
 * returned and stored the echo under (`local:<id>`). The echo may hold a body the delivered copy
 * does not, so it is adopted into the pending message before its row is built — the row's column
 * order differs from the archive engine's, so the body is taken here and not on the row.
 *
 * The echoes are looked up BY ID, in chunks, rather than scanned with `LIKE 'local:%'`: only an
 * echo this batch names can be adopted at all (the loop below skipped every other row anyway), so
 * the equality form is the same adoption over an index lookup on `conversation_messages_remote`,
 * bounded by the batch — instead of reading back every echo the account ever wrote, on every
 * batch, for the lifetime of the account. The daemon runs this per batch and never restarts.
 */
function adoptLocalEchoes(db: IndexDatabase, batch: DeliveryBatch): void {
  if (batch.clientIds.size === 0) return;
  const wanted = [...batch.clientIds.keys()].map((clientId) => `${LOCAL_ECHO_PREFIX}${clientId}`);
  const echoes: Array<Record<string, unknown>> = [];
  for (let i = 0; i < wanted.length; i += IN_CHUNK) {
    const chunk = wanted.slice(i, i + IN_CHUNK);
    echoes.push(
      ...(db
        .prepare(
          `SELECT id, remote_id, body FROM conversation_messages
             WHERE backend = ? AND account_id = ? AND remote_id IN (${placeholders(chunk.length)})`,
        )
        .all(batch.backend, batch.accountId, ...chunk) as Array<Record<string, unknown>>),
    );
  }
  const gone: string[] = [];
  for (const echo of echoes) {
    const remoteId = String(echo.remote_id);
    const rowId = batch.clientIds.get(remoteId.slice(LOCAL_ECHO_PREFIX.length));
    const pending = rowId === undefined ? undefined : batch.messages.get(rowId);
    if (pending === undefined) continue;
    if (pending.message.text === null && typeof echo.body === 'string' && echo.body.length > 0) {
      pending.message = { ...pending.message, text: echo.body };
    }
    if (adoptEchoAttachments(db, String(echo.id), rowId!, batch.messageAttachments)) {
      pending.message = { ...pending.message, hasAttachments: true };
    }
    gone.push(String(echo.id));
  }
  runIn(db, (p) => `DELETE FROM conversation_messages WHERE id IN (${p})`, gone);
}

function messageRow(batch: DeliveryBatch, id: string, pending: PendingMessage): SqlValue[] {
  const { message: m } = pending;
  const verdict = classifyChatMessage({ kind: pending.chatKind }, m);
  const sender = m.fromSelf ? null : m.sender;
  const address = sender?.addresses[0] ?? null;
  const hasAttachments = m.hasAttachments || (m.attachments !== undefined && m.attachments.length > 0);
  return [
    id,
    chatConversationId(batch.backend, batch.accountId, pending.chatRemoteId),
    batch.backend,
    batch.accountId,
    m.notice ? 'notice' : 'bubble',
    sender?.displayName ?? null,
    address?.kind ?? null,
    address?.value ?? null,
    m.fromSelf ? 1 : 0,
    m.sentAt,
    pending.seen || m.notice ? 1 : 0,
    hasAttachments ? 1 : 0,
    verdict.classification,
    verdict.reason,
    m.remoteId,
    m.text,
    m.seq,
    sender?.remoteId ?? null,
    m.editedAt,
    m.replyToRemoteId,
    m.threadRemoteId,
    pending.peerRead ? 1 : 0,
    mentionsToJson(m.mentions),
    pending.peerDelivered === null ? null : pending.peerDelivered ? 1 : 0,
  ];
}

/**
 * What a chat merge reads back and re-inserts: the `messageRow` columns, then `reply_to_client_id`
 * and `client_id` (a delivery network sets none, but a chat the merge moves may carry them).
 */
const MESSAGE_COLUMNS = `id, conversation_id, backend, account_id, presentation, sender_name, sender_kind,
  sender_address, from_self, sent_at, seen, has_attachments, classification, classification_reason,
  remote_id, body, remote_seq, sender_peer_id, edited_at, reply_to_remote_id, thread_remote_id, peer_read, reply_to_client_id, client_id, mentions_json,
  peer_delivered`;

/**
 * Move a chat stored under `from` into `into` — one chat the network addressed two ways (a
 * WhatsApp person by phone number first, by LID once the pair was known). Messages are re-keyed
 * (a row id includes its conversation) and re-inserted in multi-row statements; members follow;
 * the `from` conversation, its cursor and participants go. A handful of statements whatever the
 * chat's size, and nothing at all for a `from` that was never stored — the common case.
 */
function mergeChat(db: IndexDatabase, batch: DeliveryBatch, from: string, into: string): boolean {
  const { backend, accountId, state } = batch;
  const source = state.chats.get(from);
  if (!source || from === into) return false;
  const conv = (chatRemoteId: string) => chatConversationId(backend, accountId, chatRemoteId);
  const rows = db
    .prepare(`SELECT ${MESSAGE_COLUMNS} FROM conversation_messages WHERE conversation_id = ?`)
    .all(conv(from)) as Array<Record<string, unknown>>;
  const columns = MESSAGE_COLUMNS.split(',').map((c) => c.trim());
  insertMany(
    db,
    `INSERT OR REPLACE INTO conversation_messages (${MESSAGE_COLUMNS})`,
    rows.map((r) =>
      columns.map((c): SqlValue => {
        if (c === 'id') return deliveredMessageId(backend, accountId, into, String(r.remote_id));
        if (c === 'conversation_id') return conv(into);
        const v = r[c];
        return v === undefined ? null : (v as SqlValue);
      }),
    ),
  );
  // Move the attachments with their messages; the source rows go when the source messages go.
  const attachments = db
    .prepare(
      `SELECT m.id AS old_id, m.remote_id, a.idx, a.filename, a.mime_type, a.size, a.kind,
              a.width, a.height, a.duration_ms, a.handle, a.thumb_handle, a.thumb_state, a.blur_hash, a.description
         FROM message_attachments a
         JOIN conversation_messages m ON m.id = a.message_id
        WHERE m.conversation_id = ?`,
    )
    .all(conv(from)) as Array<{
      old_id: unknown;
      remote_id: unknown;
      idx: unknown;
      filename: unknown;
      mime_type: unknown;
      size: unknown;
      kind: unknown;
      width: unknown;
      height: unknown;
      duration_ms: unknown;
      handle: unknown;
      thumb_handle: unknown;
      thumb_state: unknown;
      blur_hash: unknown;
      description: unknown;
    }>;
  insertMany(
    db,
    `INSERT OR IGNORE INTO message_attachments
       (message_id, idx, filename, mime_type, size, kind, width, height, duration_ms, handle, thumb_handle, thumb_state, blur_hash, description)`,
    attachments.map(
      (r) =>
        [
          deliveredMessageId(backend, accountId, into, String(r.remote_id)),
          r.idx,
          r.filename,
          r.mime_type,
          r.size,
          r.kind,
          r.width,
          r.height,
          r.duration_ms,
          r.handle,
          r.thumb_handle,
          r.thumb_state,
          r.blur_hash,
          r.description,
        ] as SqlValue[],
    ),
  );
  for (const r of attachments) {
    if (r.thumb_state === 'stored') {
      moveThumbnail(String(r.old_id), deliveredMessageId(backend, accountId, into, String(r.remote_id)), Number(r.idx));
    }
  }
  const reactions = db
    .prepare(
      `SELECT m.remote_id, r.reactor, r.emoji FROM message_reactions r
         JOIN conversation_messages m ON m.id = r.message_id
        WHERE m.conversation_id = ?`,
    )
    .all(conv(from)) as Array<{ remote_id: unknown; reactor: unknown; emoji: unknown }>;
  insertMany(
    db,
    'INSERT OR REPLACE INTO message_reactions (message_id, reactor, emoji)',
    reactions.map(
      (r) =>
        [deliveredMessageId(backend, accountId, into, String(r.remote_id)), r.reactor, r.emoji] as SqlValue[],
    ),
  );
  db.prepare(
    `DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM conversation_messages WHERE conversation_id = ?)`,
  ).run(conv(from));
  db.prepare('DELETE FROM conversation_messages WHERE conversation_id = ?').run(conv(from));
  db.prepare(
    `INSERT OR REPLACE INTO chat_members (conversation_id, backend, account_id, peer_id)
       SELECT ?, backend, account_id, peer_id FROM chat_members WHERE conversation_id = ?`,
  ).run(conv(into), conv(from));
  for (const table of ['chat_members', 'chat_cursors', 'conversation_participants']) {
    db.prepare(`DELETE FROM ${table} WHERE conversation_id = ?`).run(conv(from));
  }
  db.prepare('DELETE FROM conversations WHERE id = ?').run(conv(from));
  const target = state.chats.get(into);
  const seqs = [target?.lastSeq, source.lastSeq].filter((n): n is number => typeof n === 'number');
  state.chats.set(into, {
    kind: target?.kind ?? source.kind,
    title: target?.title ?? source.title,
    lastSeq: seqs.length > 0 ? Math.max(...seqs) : null,
  });
  state.chats.delete(from);
  // The target's row, cursor and aggregates are written by the batch this merge belongs to.
  batch.touchedChats.add(into);
  batch.mergedAway.add(from);
  return true;
}

/** Write one batch's rows. Runs inside the caller's transaction. */
/**
 * Write what the server last said about a linked device.
 *
 * The delivery-only accounts have no folder to sync into, so `accounts` is the one table they
 * share with the mail side and the only place a state can live that a status report reads.
 */
function recordLinkState(
  db: IndexDatabase,
  backend: string,
  accountId: string,
  dropped: boolean,
  now: Date,
): void {
  const row = db.prepare('SELECT id, link_dropped_at FROM accounts WHERE id = ?').get(accountId) as
    | { id: string; link_dropped_at: string | null }
    | undefined;
  const was = row?.link_dropped_at != null;
  if (row === undefined) {
    db.prepare('INSERT INTO accounts (id, provider, last_sync_at, link_dropped_at) VALUES (?, ?, ?, ?)').run(
      accountId,
      backend,
      now.toISOString(),
      dropped ? now.toISOString() : null,
    );
  } else {
    db.prepare('UPDATE accounts SET link_dropped_at = ?, last_sync_at = ? WHERE id = ?').run(
      dropped ? now.toISOString() : null,
      now.toISOString(),
      accountId,
    );
  }
  // Only a flip is news: every run rewrites this, and a journal row per run would be noise.
  if (was !== dropped) appendChangesTransaction(db, [{ kind: 'accounts', backend, accountId }], now);
}

function writeBatchRows(db: IndexDatabase, batch: DeliveryBatch, syncedAt: string): void {
  const { backend, accountId, state } = batch;
  const conv = (chatRemoteId: string) => chatConversationId(backend, accountId, chatRemoteId);
  {
    adoptLocalEchoes(db, batch);
    // Deletions first: words the user or the sender took back must not outlive that here.
    runIn(db, (p) => `DELETE FROM conversation_messages WHERE id IN (${p})`, [...batch.deletedMessages]);
    if (batch.deletedMessages.size > 0) {
      sweepThumbnailsOf(db, [...batch.deletedMessages]);
      runIn(db, (p) => `DELETE FROM message_attachments WHERE message_id IN (${p})`, [...batch.deletedMessages]);
      runIn(db, (p) => `DELETE FROM message_reactions WHERE message_id IN (${p})`, [...batch.deletedMessages]);
    }
    const cleared = [...batch.clearedChats, ...batch.deletedChats].map(conv);
    // The rows hanging off a message go first: the subqueries below find them through the messages.
    if (cleared.length > 0) {
      sweepThumbnails(
        db,
        `message_id IN (SELECT id FROM conversation_messages WHERE conversation_id IN (${placeholders(cleared.length)}))`,
        cleared,
      );
      db.prepare(
        `DELETE FROM message_reactions WHERE message_id IN
           (SELECT id FROM conversation_messages WHERE conversation_id IN (${placeholders(cleared.length)}))`,
      ).run(...cleared);
      db.prepare(
        `DELETE FROM message_attachments WHERE message_id IN
           (SELECT id FROM conversation_messages WHERE conversation_id IN (${placeholders(cleared.length)}))`,
      ).run(...cleared);
    }
    runIn(db, (p) => `DELETE FROM conversation_messages WHERE conversation_id IN (${p})`, cleared);
    const gone = [...batch.deletedChats].map(conv);
    for (const table of ['chat_members', 'chat_cursors', 'conversation_participants', 'conversations']) {
      const column = table === 'conversations' ? 'id' : 'conversation_id';
      runIn(db, (p) => `DELETE FROM ${table} WHERE ${column} IN (${p})`, gone);
    }

    const touched = [...batch.touchedChats].filter((id) => state.chats.has(id));
    // A replace resets the aggregates; the UPDATE below recomputes them in this transaction.
    insertMany(
      db,
      `INSERT OR REPLACE INTO conversations
         (id, backend, account_id, kind, title, classification, classification_reason)`,
      touched.map((id) => {
        const chat = state.chats.get(id) as KnownChat;
        const broadcast = chat.kind === 'broadcast';
        return [
          conv(id),
          backend,
          accountId,
          chat.kind === 'direct' ? 'direct' : 'group',
          chat.title,
          broadcast ? 'automated' : 'conversational',
          broadcast ? 'broadcast' : 'chat-member',
        ];
      }),
    );
    insertMany(
      db,
      `INSERT OR REPLACE INTO conversation_messages
         (id, conversation_id, backend, account_id, presentation, sender_name, sender_kind,
          sender_address, from_self, sent_at, seen, has_attachments, classification, classification_reason,
          remote_id, body, remote_seq, sender_peer_id, edited_at, reply_to_remote_id, thread_remote_id, peer_read, mentions_json,
          peer_delivered)`,
      [...batch.messages].map(([id, pending]) => messageRow(batch, id, pending)),
    );
    insertMany(
      db,
      `INSERT OR IGNORE INTO message_attachments
         (message_id, idx, filename, mime_type, size, kind, width, height, duration_ms, handle, thumb_handle, thumb_state, blur_hash, description)`,
      batch.messageAttachments,
    );
    for (const [id, edit] of batch.edits) {
      db.prepare('UPDATE conversation_messages SET search_key = NULL, body = ?, mentions_json = ?, edited_at = ? WHERE id = ?').run(
        edit.text,
        mentionsToJson(edit.mentions),
        edit.editedAt,
        id,
      );
    }
    for (const { messageId, reactor, emoji } of batch.reactions.values()) {
      // One reaction per person: the new one replaces whatever the reactor had before.
      db.prepare('DELETE FROM message_reactions WHERE message_id = ? AND reactor = ?').run(messageId, reactor);
      if (emoji === null) continue;
      // Only a message that is stored (or written just above): a reaction to an unknown one is dropped.
      db.prepare(
        `INSERT OR REPLACE INTO message_reactions (message_id, reactor, emoji)
         SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM conversation_messages WHERE id = ?)`,
      ).run(messageId, reactor, emoji, messageId);
    }
    runIn(db, (p) => `UPDATE conversation_messages SET peer_read = 1 WHERE from_self = 1 AND id IN (${p})`, [
      ...batch.peerRead,
    ]);
    // A receipt that named no chat: its remote ids find the rows, wherever they are stored. Only
    // the user's own messages qualify — a receipt is about what the user sent.
    runIn(
      db,
      (p) => `UPDATE conversation_messages SET peer_read = 1
                WHERE from_self = 1 AND backend = ? AND account_id = ? AND remote_id IN (${p})`,
      [...batch.peerReadByRemoteId],
      backend,
      accountId,
    );
    // A failure report never undoes a delivery: the device had it, whatever came after.
    for (const [id, delivered] of batch.peerDelivery) {
      db.prepare(
        `UPDATE conversation_messages SET peer_delivered = CASE WHEN peer_delivered = 1 THEN 1 ELSE ? END
          WHERE from_self = 1 AND id = ?`,
      ).run(delivered ? 1 : 0, id);
    }
    for (const [remoteId, delivered] of batch.peerDeliveryByRemoteId) {
      db.prepare(
        `UPDATE conversation_messages SET peer_delivered = CASE WHEN peer_delivered = 1 THEN 1 ELSE ? END
          WHERE from_self = 1 AND backend = ? AND account_id = ? AND remote_id IN (?, ?)`,
      ).run(delivered ? 1 : 0, backend, accountId, remoteId, `${LOCAL_ECHO_PREFIX}${remoteId}`);
    }
    // Read on another device: everything but the newest `unread` incoming messages is read.
    for (const [chatRemoteId, unread] of batch.chatRead) {
      const id = conv(chatRemoteId);
      db.prepare(
        `UPDATE conversation_messages SET seen = CASE
           WHEN from_self = 1 THEN 1
           WHEN id IN (SELECT id FROM conversation_messages WHERE conversation_id = ? AND from_self = 0
                        ORDER BY remote_seq DESC, sent_at DESC LIMIT ?) THEN 0
           ELSE 1 END
         WHERE conversation_id = ?`,
      ).run(id, unread, id);
    }

    insertMany(
      db,
      'INSERT OR REPLACE INTO chat_peers (backend, account_id, peer_id, display_name, addresses_json, is_bot)',
      [...batch.touchedPeers].map((peerId) => {
        const peer = state.peers.get(peerId) as KnownPeer;
        return [
          backend,
          accountId,
          peerId,
          peer.displayName,
          JSON.stringify(peer.addresses),
          peer.bot ? 1 : 0,
        ];
      }),
    );
    // REPLACE, not IGNORE: libgda warns for every ignored insert (see chat-sync.ts).
    insertMany(db, 'INSERT OR REPLACE INTO chat_members (conversation_id, backend, account_id, peer_id)', [
      ...batch.members.values(),
    ]);
    insertMany(
      db,
      `INSERT INTO chat_cursors
         (conversation_id, backend, account_id, chat_id, kind, last_seq, read_inbox_seq, read_outbox_seq, last_sync_at)`,
      touched.map((id) => {
        const chat = state.chats.get(id) as KnownChat;
        return [conv(id), backend, accountId, id, chat.kind, chat.lastSeq, null, null, syncedAt];
      }),
      undefined,
      // An upsert, not REPLACE: REPLACE deletes the row, which resets `last_cursor`, `probe_seq`
      // and the read marks this statement does not name.
      ` ON CONFLICT(conversation_id) DO UPDATE SET kind = excluded.kind, last_seq = excluded.last_seq,
         last_sync_at = excluded.last_sync_at`,
    );
    fillSearchKeys(db);
    runIn(
      db,
      (p) => `UPDATE conversation_messages SET seen = 1
                WHERE from_self = 0 AND seen = 0 AND conversation_id IN (${p})
                  AND sent_at <= (SELECT r.read_through FROM conversation_read_state r
                                   WHERE r.conversation_id = conversation_messages.conversation_id)`,
      touched.map(conv),
    );
    runIn(
      db,
      (p) => conversationTotalsSql(`id IN (${p})`),
      touched.map(conv),
    );
    // A peer-only batch (a name, an address) changed no conversation and journals nothing.
    const changed = new Set<string>();
    for (const id of [
      ...batch.touchedChats,
      ...batch.deletedChats,
      ...batch.clearedChats,
      ...batch.mergedAway,
      ...[...batch.messages.values()].map((p) => p.chatRemoteId),
    ]) {
      changed.add(conv(id));
    }
    for (const edit of batch.edits.values()) changed.add(edit.conversationId);
    for (const reaction of batch.reactions.values()) changed.add(conv(reaction.chatRemoteId));
    appendChanges(db, [
      ...[...changed].map((conversationId) => ({
        kind: 'messages' as const,
        backend,
        accountId,
        conversationId,
      })),
      // A receipt that named no chat: it changed some message, the account is all we know.
      ...(batch.peerReadByRemoteId.size > 0 || batch.peerDeliveryByRemoteId.size > 0
        ? [{ kind: 'messages' as const, backend, accountId }]
        : []),
    ]);
  }
}

/**
 * Write one batch of events in ONE transaction. A `chat-merged` whose source chat is stored
 * splits the batch: what came before it is written first, then the merge, then the rest — so
 * every event sees the chats exactly as the ones before it left them, without re-keying events
 * in memory. A merge of a chat never stored does not split anything.
 */
function writeEvents(
  db: IndexDatabase,
  backend: string,
  accountId: string,
  state: AccountState,
  events: readonly DeliveryEvent[],
  syncedAt: string,
  applyChatFlags = true,
): { added: number; edited: number; removed: number } {
  const totals = { added: 0, edited: 0, removed: 0 };
  withTransaction(db, () => {
    // Read inside the write's transaction, so a block set a moment ago holds for this batch.
    const blocked = loadBlockedIds(db, backend, accountId);
    let batch = new DeliveryBatch(backend, accountId, state, blocked);
    const flush = () => {
      writeBatchRows(db, batch, syncedAt);
      totals.added += batch.added;
      totals.edited += batch.edited;
      totals.removed += batch.removed;
      batch = new DeliveryBatch(backend, accountId, state, blocked);
    };
    for (const event of events) {
      if (event.type === 'chat-merged') {
        if (!state.chats.has(event.from) || event.from === event.into) continue;
        flush();
        mergeChat(db, batch, event.from, event.into);
        continue;
      }
      batch.apply(event);
    }
    flush();
    fillSearchKeys(db);
  });
  // After the write: the conversation rows must exist, and the flag is its own transaction.
  // The last report per chat wins; `ui.syncChatFlags` off still fills the `remote_*` mirror.
  const mutes = new Map<string, Extract<DeliveryEvent, { type: 'chat-mute' }>['mute']>();
  for (const event of events) if (event.type === 'chat-mute') mutes.set(event.chatRemoteId, event.mute);
  for (const [chatRemoteId, mute] of mutes) {
    try {
      applyRemoteMute(db, chatConversationId(backend, accountId, chatRemoteId), mute, { apply: applyChatFlags });
    } catch {
      // A flag that did not land is reported again with the next chat update; the batch is written.
    }
  }
  const pins = new Map<string, boolean>();
  for (const event of events) if (event.type === 'chat-pin') pins.set(event.chatRemoteId, event.pinned);
  for (const [chatRemoteId, pinned] of pins) {
    try {
      applyRemoteFavourite(db, chatConversationId(backend, accountId, chatRemoteId), pinned, { apply: applyChatFlags });
    } catch {
      // Reported again with the next chat update.
    }
  }
  return totals;
}

/** What `raceAbort` resolves with when the run was stopped before the work finished. */
const ABORTED = Symbol('aborted');

/**
 * A failure in a form that can be logged: the error's NAME and CODE, never its message.
 *
 * Chosen deliberately. Baileys and libsignal put network detail in the message, and a network
 * error can name what it was talking to — a JID, a phone number, a display name — and the log
 * line is a file that gets copied and pasted around (ADR 0002 §6). The name and the code are
 * structural: `Error`, `SqliteError`, `ECONNRESET`, HTTP 401.
 *
 * ONE message is let through: `<name> is not a function`. That is not the network talking, it is
 * a method the runtime does not have — our own bug, and the property name is the only thing that
 * says which. The shape is matched, not the type, so nothing else rides along: a WhatsApp
 * reconnect that logged a bare `TypeError` cost an afternoon before the message was recovered by
 * hand, and it read `writeUint8 is not a function` — a missing Buffer alias in gjsify.
 */
function shortReason(err: unknown): string {
  if (!(err instanceof Error)) return 'Error';
  const code = (err as { code?: unknown }).code;
  const status = (err as { output?: { statusCode?: unknown } }).output?.statusCode;
  const parts = [err.name];
  if (typeof code === 'number' || typeof code === 'string') parts.push(String(code));
  if (typeof status === 'number') parts.push(String(status));
  const missingMethod = MISSING_METHOD.exec(err.message);
  if (missingMethod) return `${parts.join('/')}: ${missingMethod[0]}`;
  // The second exception: a `logReason` the backend set itself from its own fixed texts ("the SIM
  // is missing"). Without it, a modem that waited out a missing SIM for two hours logged
  // `SmsTransientError` thirty times and never why.
  const vouched = (err as { logReason?: unknown }).logReason;
  if (typeof vouched === 'string' && vouched) return `${parts.join('/')}: ${vouched.slice(0, REASON_MAX)}`;
  return parts.join('/');
}

/**
 * `foo.bar is not a function`, as every engine spells it — and nothing else. A JID, a phone
 * number or a display name cannot match: the whole message must be a dotted identifier followed
 * by exactly that phrase.
 */
const MISSING_METHOD = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)* is not a function$/;

/**
 * `work`, or `ABORTED` the moment the run is stopped.
 *
 * Needed wherever a promise can be pending while the run is asked to end — the listener is
 * attached once, and an `addEventListener` on an ALREADY aborted signal never fires, so a plain
 * `await work` behind a later `addEventListener` is a hang waiting for a network timeout.
 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | typeof ABORTED> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.resolve(ABORTED);
  return new Promise<T | typeof ABORTED>((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

/**
 * The wait between two connects: `ms`, cut short once the backend hints that a connect may work
 * now (`whenMayConnect`: the modem is back). Never shorter than the first backoff step, so a burst
 * of hints — a modem announces several state changes while its SIM starts — cannot spin the loop.
 *
 * The wait is interruptible by default: a daemon that is asked to stop does not sit out a backoff
 * first. An injected `sleep` is the test's own, and answers at once.
 */
async function backoff(
  ms: number,
  stop: AbortSignal,
  injected: ((ms: number) => Promise<void>) | undefined,
  whenMayConnect: DeliveryBackend['whenMayConnect'],
  accountId: string,
): Promise<void> {
  const watch = new AbortController();
  const onStop = (): void => watch.abort();
  stop.addEventListener('abort', onStop, { once: true });
  if (stop.aborted) watch.abort();
  const sleep = injected ?? ((wait: number) => abortableSleep(wait, watch.signal));
  const floor = Math.min(ms, RECONNECT_FIRST_MS);
  try {
    if (whenMayConnect === undefined || ms <= floor || watch.signal.aborted) {
      await sleep(ms);
      return;
    }
    // Watched from the start of the wait, so a hint during the floor is not missed; one that
    // rejects is no hint at all, and the timer decides.
    const hint = Promise.resolve()
      .then(() => whenMayConnect(accountId, watch.signal))
      .catch(() => new Promise<void>(() => undefined));
    await sleep(floor);
    await Promise.race([sleep(ms - floor), hint]);
  } finally {
    stop.removeEventListener('abort', onStop);
    watch.abort();
  }
}

/**
 * List the accounts again each time the backend hints the list may have changed, until the run
 * stops: a daemon started at boot, before ModemManager had probed the modem, listed no SMS account
 * and never followed one (#629). At most one listing per first backoff step, so a modem that
 * announces state after state cannot turn this into a loop. Without a hint, or without a signal
 * that ends the run, there is nothing to watch and this returns at once.
 */
async function watchAccounts(
  backend: DeliveryBackend,
  options: DeliverySyncOptions,
  found: (accounts: Awaited<ReturnType<DeliveryBackend['listAccounts']>>) => void,
): Promise<void> {
  const signal = options.signal;
  if (backend.whenAccountsMayChange === undefined || signal === undefined) return;
  const sleep = options.sleep ?? ((ms: number) => abortableSleep(ms, signal));
  // A watcher that stops on abort may never settle (the SMS one does not), so the stop is raced in.
  const stopped = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  while (!signal.aborted) {
    try {
      await Promise.race([backend.whenAccountsMayChange(signal), stopped]);
    } catch {
      return;
    }
    if (signal.aborted) return;
    try {
      found((await backend.listAccounts()).filter((a) => !options.accountId || a.id === options.accountId));
    } catch {
      // A listing that fails now may work on the next hint.
    }
    await sleep(RECONNECT_FIRST_MS);
  }
}

/** One session of one account, from connect to close. Reports into `result` as it goes. */
async function runSession(
  db: IndexDatabase,
  backend: DeliveryBackend,
  account: { id: string; identity: string; provider: string; address?: string },
  mode: DeliveryMode,
  now: () => Date,
  signal: AbortSignal | undefined,
  onProgress: ((event: DeliveryProgress) => void) | undefined,
  onSession: DeliverySyncOptions['onSession'],
  applyChatFlags: boolean,
  result: DeliveryAccountSyncResult,
  /** Why the last session ended, in a form that can be logged. Read after the call. */
  note: { reason: string | null },
): Promise<DeliveryOutcome> {
  const name = backend.manifest.name;
  note.reason = null;
  // The connect is the one step that can be pending for a LONG time — a network that is down
  // waits out its own timeouts — so it is raced against the stop, and a session that arrives
  // afterwards is closed at once: nobody is left to read it, and an open session acknowledges.
  const connecting = backend.connect(account.id, { mode });
  let session: DeliverySession;
  try {
    const raced = await raceAbort(connecting, signal);
    if (raced === ABORTED) {
      void connecting.then((late) => late.close()).catch(() => undefined);
      return { caughtUp: false, error: null, loggedOut: false };
    }
    session = raced;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    // A connect that failed has no session and no progress event of its own, so the reason is
    // remembered for the reconnect line: "reconnect in 5000 ms" on its own says nothing.
    note.reason = shortReason(err);
    result.error = error;
    return { caughtUp: false, error, loggedOut: false };
  }
  // The abort can land in the same tick the connect resolved; a listener added now would never
  // fire, so the state is checked instead of only subscribed to.
  if (signal?.aborted) {
    await session.close().catch(() => undefined);
    return { caughtUp: false, error: null, loggedOut: false };
  }
  onProgress?.({ backend: name, accountId: account.id, type: 'connected' });
  // Handed over only now: a session the caller could reach before it is connected, or after the
  // `finally` below withdrew it, is one it would send on when there is nothing to send on.
  onSession?.({ backend: name, accountId: account.id }, session);

  const state = loadState(db, name, account.id);
  // An abort closes the session: `nextBatch()` then resolves null and the loop ends normally,
  // with whatever Baileys (or libsignal) still hands over on the way out written first. That
  // close is kept so the `finally` below awaits it instead of closing a second time.
  let closing: Promise<void> | null = null;
  const onAbort = () => {
    closing ??= session.close().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort);
  try {
    for (;;) {
      const events = await session.nextBatch();
      if (events === null) break;
      if (events.length === 0) continue;
      // A failed write stops the account: asking for more would acknowledge messages that
      // then exist nowhere (and the session keeps the batch in its journal for the next run).
      const written = writeEvents(db, name, account.id, state, events, now().toISOString(), applyChatFlags);
      result.batches++;
      result.added += written.added;
      result.edited += written.edited;
      result.removed += written.removed;
      onProgress?.({
        backend: name,
        accountId: account.id,
        type: 'batch',
        batches: result.batches,
        added: written.added,
        edited: written.edited,
        removed: written.removed,
      });
    }
    const outcome = session.outcome();
    // A session that ends on its own says why in the reconnect line; without this the line reads
    // "reconnect in 5000 ms" for a drop nobody can explain afterwards.
    if (outcome.error) note.reason = outcome.error.slice(0, REASON_MAX);
    result.caughtUp = outcome.caughtUp;
    result.error = outcome.error;
    // Persist what the server said about this device, so a later status report can state it
    // instead of guessing from a file. Cleared on every run that reaches the account, because a
    // link can come back and an old "dropped" would then be a lie.
    recordLinkState(db, name, account.id, outcome.loggedOut === true, now());
    if (outcome.loggedOut) result.loggedOut = true;
    if (outcome.setAside) result.setAside = outcome.setAside;
    if (outcome.undecryptable) result.undecryptable = outcome.undecryptable;
    if (outcome.skipped && Object.keys(outcome.skipped).length > 0) {
      result.skipped = { ...outcome.skipped };
    }
    return outcome;
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    return { caughtUp: false, error: result.error, loggedOut: false };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // Withdrawn BEFORE the close: from here on the connection is going away, and a send that
    // started against it would be sending into a socket about to be shut.
    onSession?.({ backend: name, accountId: account.id }, null);
    if (closing) {
      // Already closing because the run was stopped: await that, do not close again.
      await closing;
    } else {
      try {
        await session.close();
      } catch {
        // A failed goodbye does not undo what was written.
      }
    }
  }
}

/**
 * Receive for one account until the run is over: a `catch-up` session ends on its own, a
 * `follow` one reconnects (with backoff) until the signal says stop or the device is gone.
 */
async function receiveAccount(
  db: IndexDatabase,
  backend: DeliveryBackend,
  account: { id: string; identity: string; provider: string; address?: string },
  options: DeliverySyncOptions,
): Promise<DeliveryAccountSyncResult> {
  const mode = options.mode ?? 'catch-up';
  const now = options.now ?? (() => new Date());
  const onProgress = options.onProgress;
  const name = backend.manifest.name;
  const result: DeliveryAccountSyncResult = {
    backend: name,
    accountId: account.id,
    batches: 0,
    added: 0,
    edited: 0,
    removed: 0,
    caughtUp: false,
    error: null,
  };
  // Stopped before this account even started: no lease, no connect, no write. (A listener added
  // to an already aborted signal never fires, so the state has to be read.)
  if (options.signal?.aborted) return result;
  try {
    upsertAccount(db, account);
  } catch (err) {
    // Bookkeeping, not delivery: this account is reported and skipped, and the run carries on.
    result.error = err instanceof Error ? err.message : String(err);
    return result;
  }

  // This account's own stop signal: the run's abort, plus a lost lease and a wait that is over.
  // Per account, so one stolen lease stops one account and not the daemon. Re-made for each
  // cycle, because a cycle that ends on a lease problem goes round again.
  let stop = new AbortController();
  const onRunAbort = () => stop.abort();
  options.signal?.addEventListener('abort', onRunAbort);

  // The lease (ADR 0002 §4), and BOTH modes take it before their first connect. One side taking
  // it is not a lock: a `sync` in the middle of a WhatsApp catch-up (up to ten minutes) would
  // still let a daemon connect to the same account, and two devices on one account each
  // acknowledge half the copy.
  const holder = options.holder ?? String(process.pid);
  const interval = options.leaseIntervalMs ?? LEASE_HEARTBEAT_MS;
  let wait = RECONNECT_FIRST_MS;
  let attempt = 0;
  const stopped = (reason: 'aborted' | 'logged-out') => {
    onProgress?.({ backend: name, accountId: account.id, type: 'stopped', reason });
    return result;
  };

  // One lease-and-sessions cycle. Several of them, because a cycle that has to give its lease up
  // goes back to the top and takes it again rather than leaving the account unreceived.
  for (;;) {
    let waitingFor: string | null = null;
    let leaseHeld = false;
    for (;;) {
      let take: LeaseTake;
      try {
        take = takeReceiveLease(db, name, account.id, holder, now(), interval);
      } catch {
        // The index was busy — another writer was mid-transaction. Not knowing who holds the
        // account is the same as not holding it, so wait rather than connect blind.
        take = { acquired: false, holder: null, heartbeatAt: null };
      }
      if (take.acquired) {
        leaseHeld = true;
        break;
      }
      if (mode !== 'follow') {
        // A bounded run does not wait: it reports the holder and leaves the account to it. Not an
        // error — those messages ARE arriving, and a run that red-flagged a working daemon would
        // teach the user to ignore red flags.
        if (take.holder === null) {
          // The index was busy, not held: "received by the running daemon" would be a lie about
          // a process that does not exist.
          result.indexBusy = true;
          onProgress?.({ backend: name, accountId: account.id, type: 'lease-busy' });
        } else {
          result.heldBy = take.holder;
          onProgress?.({
            backend: name,
            accountId: account.id,
            type: 'lease-held',
            holder: take.holder,
          });
        }
        options.signal?.removeEventListener('abort', onRunAbort);
        return result;
      }
      // A daemon waits for the lease and keeps taking it until it gets it: giving the account up
      // for good would mean never receiving it again. Logged once per holder, not once per try.
      if (take.holder !== waitingFor) {
        waitingFor = take.holder;
        onProgress?.({
          backend: name,
          accountId: account.id,
          type: 'lease-waiting',
          holder: take.holder,
        });
      }
      await abortableSleep(interval, stop.signal);
      if (stop.signal.aborted) {
        options.signal?.removeEventListener('abort', onRunAbort);
        return stopped('aborted');
      }
    }

    // Refreshed while receiving: a run that stops refreshing is a crashed run, and a `sync` or a
    // second daemon may take the account over. A `false` says somebody else is on this account
    // NOW — two receivers split the copy, so this session closes. A follow run then waits for the
    // lease like at its start: giving the account up for good would leave it unreceived until a
    // restart. A THROW says the index was busy, which is not the same thing: nobody necessarily
    // holds the lease, so the next tick tries again. Two busy ticks in a row are not a hiccup
    // either — the account stops before its lease can look stale (three intervals), and the cycle
    // below takes it back.
    let leaseLost = false;
    let busyTicks = 0;
    const heartbeat = setInterval(() => {
      let refreshed: boolean;
      try {
        refreshed = refreshReceiveLease(db, name, account.id, holder, now(), interval);
      } catch {
        busyTicks++;
        if (busyTicks < 2) return;
        onProgress?.({ backend: name, accountId: account.id, type: 'lease-unrefreshable' });
        stop.abort();
        return;
      }
      busyTicks = 0;
      if (refreshed) return;
      leaseLost = true;
      onProgress?.({ backend: name, accountId: account.id, type: 'lease-lost' });
      stop.abort();
    }, interval);

    let retake = false;
    const note: { reason: string | null } = { reason: null };
    try {
      for (;;) {
        const openedAt = now().getTime();
        attempt++;
        const outcome = await runSession(
          db,
          backend,
          account,
          mode,
          now,
          stop.signal,
          onProgress,
          options.onSession,
          options.applyChatFlags !== false,
          result,
          note,
        );
        if (mode !== 'follow') return result;
        if (stop.signal.aborted) {
          // Stopped by the heartbeat over a lease it lost or could not refresh: go round again,
          // unless the RUN was stopped, which no retry can undo.
          retake = (busyTicks >= 2 || leaseLost) && !options.signal?.aborted;
          break;
        }
        // The network dropped the device (logged out, unlinked): the credentials are gone, and
        // every reconnect would fail the same way — the run says so and stops this account.
        if (outcome.loggedOut) {
          onProgress?.({
            backend: name,
            accountId: account.id,
            type: 'logged-out',
            error: outcome.error,
          });
          return stopped('logged-out');
        }
        // A session that stayed up is a healthy network: the next drop starts at the beginning
        // again instead of inheriting a backoff from a bad hour.
        if (now().getTime() - openedAt >= RECONNECT_HEALTHY_MS) wait = RECONNECT_FIRST_MS;
        onProgress?.({
          backend: name,
          accountId: account.id,
          type: 'reconnect',
          delayMs: wait,
          attempt,
          reason: note.reason,
        });
        await backoff(wait, stop.signal, options.sleep, backend.whenMayConnect?.bind(backend), account.id);
        if (stop.signal.aborted) {
          // Stopped by the heartbeat over a lease it lost or could not refresh: go round again,
          // unless the RUN was stopped, which no retry can undo.
          retake = (busyTicks >= 2 || leaseLost) && !options.signal?.aborted;
          break;
        }
        wait = Math.min(wait * 2, RECONNECT_CAP_MS);
      }
    } finally {
      clearInterval(heartbeat);
      if (leaseHeld) {
        // Nothing in a `finally` may reject: the other accounts' loops are still writing, and a
        // rejection here would take the whole run down under them. A lease we cannot drop expires
        // by itself, so leaving it is a "left behind", not a failure.
        try {
          releaseReceiveLease(db, name, account.id, holder);
        } catch {
          // Swallowed on purpose — see above.
        }
      }
    }
    if (!retake) {
      options.signal?.removeEventListener('abort', onRunAbort);
      if (leaseLost) {
        result.error = 'the receive lease was taken by another process — this account stopped receiving';
      }
      return stopped('aborted');
    }
    // A fresh stop signal for the next cycle, still bound to the run's own abort.
    stop = new AbortController();
    options.signal?.removeEventListener('abort', onRunAbort);
    options.signal?.addEventListener('abort', onRunAbort);
    attempt = 0;
  }
}

/**
 * Receive what every account of one delivery backend has queued, and write it to the index.
 *
 * `catch-up` walks the accounts one after another: a bounded run reports per account, and one
 * slow account must not eat the whole budget. `follow` runs them all at once — a follow session
 * ends only when it is closed, so a queue would starve every account behind the first.
 */
export async function receiveDeliveries(
  db: IndexDatabase,
  backend: DeliveryBackend,
  options: DeliverySyncOptions = {},
): Promise<DeliverySyncResult> {
  const mode = options.mode ?? 'catch-up';
  const accounts = (await backend.listAccounts()).filter(
    (a) => !options.accountId || a.id === options.accountId,
  );
  // The lease is taken inside `receiveAccount`, by both modes — that is the only place that
  // connects an account, so it is the only place that has to hold it.
  const settled = new Map<string, DeliveryAccountSyncResult>();
  if (mode === 'follow') {
    // Every account at once: a follow session ends only when it is closed, so a queue would
    // starve every account behind the first.
    const running = new Map<string, Promise<void>>();
    const start = (account: (typeof accounts)[number]): void => {
      if (running.has(account.id)) return;
      if (!accounts.includes(account)) accounts.push(account);
      running.set(
        account.id,
        receiveAccount(db, backend, account, options).then((result) => void settled.set(account.id, result)),
      );
    };
    for (const account of accounts) start(account);
    const watching = watchAccounts(backend, options, (listed) => {
      for (const account of listed) start(account);
    });
    await watching;
    // `start` may have added accounts while the watch ran; each one is awaited.
    while (settled.size < running.size) await Promise.all(running.values());
  } else {
    // `catch-up` stays sequential: a bounded run reports per account, and one slow account must
    // not eat the whole budget.
    for (const account of accounts) {
      settled.set(account.id, await receiveAccount(db, backend, account, options));
    }
  }
  const results = accounts.map((account) => settled.get(account.id) as DeliveryAccountSyncResult);
  const errors = results.filter((r) => r.error !== null).length;
  return {
    accounts: results,
    added: results.reduce((n, r) => n + r.added, 0),
    removed: results.reduce((n, r) => n + r.removed, 0),
    errors,
    failed: results.length > 0 && errors === results.length,
  };
}
