/**
 * Whether the derived conversations are up to date with what they are derived from (schema v36).
 *
 * One `schema_meta` row holds the answer: empty after a write to `messages`, a token while a rebuild
 * runs, and afterwards the value of the other, small inputs that rebuild used. Triggers clear it, so
 * a write by any process counts, and one that lands during a rebuild does too: the rebuild then finds
 * its token gone and leaves the row empty.
 */

import type { IndexDatabase } from './db.ts';

const BUILT_KEY = 'conversations_built';
const BUILDING = 'building:';

export const MAIL_CHANGED_TRIGGERS: readonly string[] = ['INSERT', 'UPDATE', 'DELETE'].map(
  (write) =>
    `CREATE TRIGGER IF NOT EXISTS messages_changed_${write.toLowerCase()} AFTER ${write} ON messages
     BEGIN
       UPDATE schema_meta SET value = '' WHERE key = '${BUILT_KEY}' AND value != '';
     END`,
);

/** The inputs the stored conversations were built from; null when mail changed or no rebuild finished. */
export function builtFrom(db: IndexDatabase): string | null {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(BUILT_KEY) as
    | { value?: string }
    | undefined;
  return row?.value && !row.value.startsWith(BUILDING) ? row.value : null;
}

/** Call before the first read of a rebuild; the token goes to `finishBuild`. */
export function startBuild(db: IndexDatabase): string {
  const token = `${BUILDING}${Date.now()}-${Math.random()}`;
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(BUILT_KEY, token);
  return token;
}

/** Record `inputs`, unless mail changed or another rebuild started since `startBuild`. */
export function finishBuild(db: IndexDatabase, token: string, inputs: string): void {
  db.prepare('UPDATE schema_meta SET value = ? WHERE key = ? AND value = ?').run(inputs, BUILT_KEY, token);
}
