import { type IndexDatabase, placeholders, withTransaction } from './db.ts';

/**
 * A trigram full-text table over `conversation_messages.search_key` (#548).
 *
 * The key is already folded (case, diacritics, punctuation), and a trigram table answers
 * `MATCH '"needle"'` as "contains needle" for needles of three or more characters — the same
 * answer `search_key LIKE '%needle%'` gives, without reading every row. Needles of one or two
 * characters have no trigram and stay on `LIKE`.
 *
 * The table is contentless and keyed by the message row's rowid; triggers on
 * `conversation_messages` keep it current (insert, delete, and the `search_key` update that
 * `fillSearchKeys` makes), so no write path has to know about it. A delete through
 * `INSERT OR REPLACE` fires the delete trigger only with `recursive_triggers` on, which
 * `openIndexDb` sets.
 */
export const SEARCH_FTS_TABLE = 'conversation_messages_fts';
/** Shortest needle a trigram table can answer. */
export const SEARCH_FTS_MIN_CHARS = 3;

const READY_KEY = 'search_fts_ready';
const CURSOR_KEY = 'search_fts_cursor';
const BACKFILL_SLICE = 500;

export const SEARCH_FTS_STATEMENTS: readonly string[] = [
  // The newest-first walk behind a common needle stops at the result limit instead of sorting.
  `CREATE INDEX IF NOT EXISTS conversation_messages_sent ON conversation_messages (sent_at DESC, id DESC)`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS ${SEARCH_FTS_TABLE} USING fts5(` +
    `key, content='', contentless_delete=1, tokenize='trigram')`,
  `CREATE TRIGGER IF NOT EXISTS conversation_messages_fts_ai AFTER INSERT ON conversation_messages
     WHEN new.search_key IS NOT NULL
     BEGIN
       INSERT INTO ${SEARCH_FTS_TABLE}(rowid, key) VALUES (new.rowid, new.search_key);
     END`,
  `CREATE TRIGGER IF NOT EXISTS conversation_messages_fts_ad AFTER DELETE ON conversation_messages
     WHEN old.search_key IS NOT NULL
     BEGIN
       DELETE FROM ${SEARCH_FTS_TABLE} WHERE rowid = old.rowid;
     END`,
  `CREATE TRIGGER IF NOT EXISTS conversation_messages_fts_au AFTER UPDATE OF search_key ON conversation_messages
     BEGIN
       DELETE FROM ${SEARCH_FTS_TABLE} WHERE rowid = old.rowid;
       INSERT INTO ${SEARCH_FTS_TABLE}(rowid, key) SELECT new.rowid, new.search_key WHERE new.search_key IS NOT NULL;
     END`,
];

function meta(db: IndexDatabase, key: string): string | null {
  const row = db.prepare('SELECT value FROM schema_meta WHERE key = ?').get(key) as
    | { value?: string }
    | undefined;
  return row?.value ?? null;
}

function setMeta(db: IndexDatabase, key: string, value: string): void {
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(key, value);
}

/** True once every key that existed at the upgrade is in the table; until then search uses `LIKE`. */
export function searchIndexReady(db: IndexDatabase): boolean {
  return meta(db, READY_KEY) === '1';
}

/** Called by `migrate` when the table is created: ready at once if there is nothing to index. */
export function startSearchIndexBackfill(db: IndexDatabase): void {
  const any = db
    .prepare('SELECT 1 AS x FROM conversation_messages WHERE search_key IS NOT NULL LIMIT 1')
    .get();
  setMeta(db, CURSOR_KEY, '0');
  setMeta(db, READY_KEY, any ? '0' : '1');
}

/**
 * Index the next slice of keys that existed when the table was created. Idempotent and resumable
 * (a rowid cursor in `schema_meta`); a row a trigger already indexed is replaced, not doubled.
 * Call inside a transaction. Returns how many rows it indexed; 0 once the table is complete.
 */
export function fillSearchIndex(db: IndexDatabase, limit = BACKFILL_SLICE): number {
  if (limit <= 0 || searchIndexReady(db)) return 0;
  const cursor = Number(meta(db, CURSOR_KEY) ?? '0');
  const rows = db
    .prepare(
      `SELECT rowid AS rid, search_key AS k FROM conversation_messages
        WHERE rowid > ? AND search_key IS NOT NULL ORDER BY rowid LIMIT ${Math.floor(limit)}`,
    )
    .all(cursor) as Array<{ rid: number; k: string }>;
  if (rows.length === 0) {
    setMeta(db, READY_KEY, '1');
    return 0;
  }
  db.prepare(`DELETE FROM ${SEARCH_FTS_TABLE} WHERE rowid IN (${placeholders(rows.length)})`).run(
    ...rows.map((r) => Number(r.rid)),
  );
  const insert = db.prepare(`INSERT INTO ${SEARCH_FTS_TABLE}(rowid, key) VALUES (?, ?)`);
  for (const r of rows) insert.run(Number(r.rid), r.k);
  setMeta(db, CURSOR_KEY, String(rows[rows.length - 1]!.rid));
  return rows.length;
}

export interface BackfillOptions {
  /** Rows per transaction. */
  slice?: number;
  /** Awaited between two slices, with no transaction open: lets the daemon and the window run. */
  yieldTo?: () => Promise<void>;
  /** Stop after this many slices (a caller that wants to resume on its next tick). */
  maxSlices?: number;
}

const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Drive the index backfill to the end: one short transaction per slice, a yield in between, so
 * neither the write lock nor the event loop is held for more than a slice (#549, #581). Search
 * stays on `LIKE` until the last slice flips the ready flag. Returns how many rows it indexed.
 */
export async function backfillSearchIndex(db: IndexDatabase, options: BackfillOptions = {}): Promise<number> {
  const yieldTo = options.yieldTo ?? macrotask;
  const max = options.maxSlices ?? Number.POSITIVE_INFINITY;
  let total = 0;
  for (let i = 0; i < max && !searchIndexReady(db); i++) {
    total += withTransaction(db, () => fillSearchIndex(db, options.slice ?? BACKFILL_SLICE));
    await yieldTo();
  }
  return total;
}

/** The FTS5 phrase for a normalised needle (letters and digits only, but quoted all the same). */
export function searchFtsPhrase(needle: string): string {
  return `"${needle.replace(/"/g, '""')}"`;
}
