/**
 * Text the person typed and has not sent, one draft per chat (schema v37).
 *
 * Only the window reads and writes it. No action, CLI command or MCP tool returns a draft: it is what
 * the person has not said yet.
 */

import type { IndexDatabase } from './db.ts';
import { runIn, withTransaction } from './db.ts';

export interface ChatDraft {
  text: string;
  /** The network and account the person had chosen for it; null when none was. */
  backend: string | null;
  accountId: string | null;
}

/** A draft of a chat the index no longer has (a mail thread that was joined to another one) goes after this. */
const ORPHAN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Every draft by the id it was saved under. */
export function loadChatDrafts(db: IndexDatabase): Map<string, ChatDraft> {
  const rows = db
    .prepare('SELECT conversation_id, body, backend, account_id FROM chat_drafts')
    .all() as Array<Record<string, unknown>>;
  return new Map(
    rows.map((r) => [
      String(r.conversation_id),
      {
        text: String(r.body),
        backend: r.backend === null ? null : String(r.backend),
        accountId: r.account_id === null ? null : String(r.account_id),
      },
    ]),
  );
}

/** Keep `draft` for the chat known by `ids`, under the first of them; null removes it. */
export function saveChatDraft(db: IndexDatabase, ids: readonly string[], draft: ChatDraft | null): void {
  withTransaction(db, () => {
    runIn(db, (p) => `DELETE FROM chat_drafts WHERE conversation_id IN (${p})`, ids);
    if (draft === null || ids[0] === undefined) return;
    db.prepare(
      'INSERT INTO chat_drafts (conversation_id, body, backend, account_id, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(ids[0], draft.text, draft.backend, draft.accountId, new Date().toISOString());
  });
}

/** Drop old drafts whose chat is gone, so private text does not stay where nobody can see it. */
export function pruneChatDrafts(db: IndexDatabase, now = Date.now()): void {
  const where = 'updated_at < ? AND conversation_id NOT IN (SELECT id FROM conversations)';
  const before = new Date(now - ORPHAN_TTL_MS).toISOString();
  if (!db.prepare(`SELECT 1 AS hit FROM chat_drafts WHERE ${where} LIMIT 1`).get(before)) return;
  db.prepare(`DELETE FROM chat_drafts WHERE ${where}`).run(before);
}
