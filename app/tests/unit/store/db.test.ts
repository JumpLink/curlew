import { describe, expect, it } from '@gjsify/unit';

import {
  IndexTooNewError,
  IndexTooOldError,
  IN_CHUNK,
  insertMany,
  keepTempFilesBeside,
  migrate,
  openIndexDb,
  runIn,
  SCHEMA_VERSION,
  seqColumn,
  type IndexDatabase,
} from '@curlew/store';

/**
 * The libgda-backed `node:sqlite` reads columns, and what it hands back is a contract this
 * package's callers are written against. Two of those readings were workarounds and are now the
 * library's own behaviour, so they are pinned here rather than left to a comment:
 *
 *   - a 64-bit INTEGER is exact (gjsify#1841), so `seqColumn` is only an alias and a
 *     millisecond timestamp survives the round trip as the Number it is;
 *   - a broken query THROWS (gjsify#1838), where it used to be swallowed into an empty result.
 *     That is the change with teeth: a search that silently answered "nothing matched" now
 *     raises, which is why the FTS MATCH is built by `toFts5Match()` and not from raw input.
 *
 * Runs against the real bundled wrapper on BOTH runtimes, which is the only place the claim
 * means anything — a fixture would pin the test, not the library.
 */

/** A millisecond timestamp, the XMPP archive order and Matrix's `origin_server_ts`. */
const MS = 1_756_000_000_000;

function withDb(fn: (db: IndexDatabase) => void): void {
  const db = openIndexDb(':memory:');
  try {
    fn(db);
  } finally {
    db.close();
  }
}

export default async () => {
  await describe('reading an INTEGER column', async () => {
    await it('returns a value above 2^31 as the Number it is, not as text or nothing', async () => {
      withDb((db) => {
        db.exec('CREATE TABLE t (id TEXT, seq INTEGER)');
        insertMany(db, 'INSERT INTO t (id, seq)', [
          ['small', 42],
          ['big', MS],
          ['zero', 0],
        ]);
        // Alias and bare column must agree — that is the whole content of `seqColumn` now.
        const aliased = db.prepare(`SELECT id, ${seqColumn('seq')} FROM t`).all() as Array<{
          id: string;
          seq: unknown;
        }>;
        const plain = db.prepare('SELECT id, seq FROM t').all() as Array<{ id: string; seq: unknown }>;
        const byId = (rows: Array<{ id: string; seq: unknown }>): number =>
          Number(rows.find((r) => r.id === 'big')?.seq);
        expect(byId(aliased)).toBe(MS);
        expect(byId(aliased)).toBe(byId(plain));
        for (const row of aliased) expect(typeof row.seq).toBe('number');
      });
    });

    await it('keeps NULL null through the alias, so "no sequence" is still distinguishable', async () => {
      withDb((db) => {
        db.exec('CREATE TABLE t (id TEXT, seq INTEGER)');
        insertMany(db, 'INSERT INTO t (id, seq)', [
          ['none', null],
          ['zero', 0],
        ]);
        const rows = db.prepare(`SELECT id, ${seqColumn('seq')} FROM t`).all() as Array<{
          id: string;
          seq: unknown;
        }>;
        // The old `col || ''` could not tell them apart: both came back as a value JS could
        // coerce, and `loadCursors` relies on NULL to mean "this chat has no sequence yet".
        expect(rows.find((r) => r.id === 'none')?.seq).toBeNull();
        expect(rows.find((r) => r.id === 'zero')?.seq).toBe(0);
      });
    });

    await it('refuses a value past MAX_SAFE_INTEGER rather than rounding it', async () => {
      withDb((db) => {
        db.exec('CREATE TABLE t (v INTEGER)');
        // MAX_SAFE_INTEGER is the largest integer a double holds exactly, and it reads back;
        // one past it throws. Measured, not assumed — the earlier claim that 2^53 itself is fine
        // is wrong, and this is the test that says so.
        insertMany(db, 'INSERT INTO t (v)', [[Number.MAX_SAFE_INTEGER]]);
        const exact = db.prepare('SELECT v FROM t').get() as { v: unknown };
        expect(Number(exact.v)).toBe(Number.MAX_SAFE_INTEGER);
        insertMany(db, 'INSERT INTO t (v)', [[Number.MAX_SAFE_INTEGER + 1]]);
        // The bound is the honest one: a silent round would be a wrong sequence, and a sequence
        // decides what a sync fetches next.
        expect(() => db.prepare('SELECT v FROM t').all()).toThrow();
      });
    });
  });

  await describe('a query that cannot run', async () => {
    await it('throws instead of answering with no rows', async () => {
      withDb((db) => {
        db.exec('CREATE TABLE t (id TEXT)');
        insertMany(db, 'INSERT INTO t (id)', [['a']]);
        // Each of these used to be indistinguishable from "nothing matched", which is how a
        // broken index looks like an empty mailbox. The index's own queries are written so they
        // cannot reach this state; this is the backstop that makes a mistake loud.
        expect(() => db.prepare('SELECT nope FROM t').all()).toThrow();
        expect(() => db.prepare('SELECT * FROM ghost').all()).toThrow();
        expect(() => db.prepare('SELECT FROM WHERE').all()).toThrow();
        expect(() => db.prepare('INSERT INTO ghost (id) VALUES (?)').run('x')).toThrow();
        // A real miss is still a miss, and still not an error.
        expect(db.prepare('SELECT id FROM t WHERE id = ?').all('b')).toEqualArray([]);
        expect(db.prepare('SELECT id FROM t WHERE id = ?').get('b')).toBeUndefined();
        expect(db.prepare('SELECT id FROM t').all().length).toBe(1);
      });
    });
  });

  await describe('the execution budget', async () => {
    await it(
      'leaves reads complete after tens of thousands of writes in one process',
      async () => {
        withDb((db) => {
          db.exec('CREATE TABLE t (id TEXT, n INTEGER)');
          // Past the ~16 000 one-row `run()`s at which every SELECT used to come back empty on
          // ANY connection, a fresh one included. Multi-row writes spend fewer executions than
          // that on their own, so the loop also counts one statement per chunk — the shape the
          // sync engines actually use.
          const n = 20_000;
          const rows = Array.from({ length: n }, (_, i) => [`r${i}`, i]);
          for (let i = 0; i < rows.length; i += 100) {
            insertMany(db, 'INSERT INTO t (id, n)', rows.slice(i, i + 100));
          }
          const count = db.prepare('SELECT COUNT(*) AS total FROM t').get() as { total: unknown };
          expect(Number(count.total)).toBe(n);
          const last = db.prepare('SELECT id, n FROM t WHERE id = ?').get(`r${n - 1}`) as {
            id: string;
            n: unknown;
          };
          expect(last.id).toBe(`r${n - 1}`);
          expect(Number(last.n)).toBe(n - 1);
        });
      },
      { timeout: 300_000 },
    );
  });

  await describe('schema migration', async () => {
    await it('creates message_attachments when migrating from v13 to v14', async () => {
      withDb((db) => {
        // Simulate a v13 index: build the current schema, then drop the v14 table and rewind.
        migrate(db);
        db.exec('DROP TABLE message_attachments');
        db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '13')").run();

        migrate(db);

        const after = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_attachments'")
          .get() as { name: string };
        expect(after.name).toBe('message_attachments');
        const version = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as {
          value: string;
        };
        expect(Number(version.value)).toBe(SCHEMA_VERSION);
      });
    });

    await it('adds conversation_messages.group_id when migrating from v14 to v15', async () => {
      withDb((db) => {
        migrate(db);
        db.exec('ALTER TABLE conversation_messages DROP COLUMN group_id');
        db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '14')").run();

        migrate(db);

        const columns = (
          db.prepare('PRAGMA table_info(conversation_messages)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(columns.includes('group_id')).toBe(true);
        const version = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get() as {
          value: string;
        };
        expect(Number(version.value)).toBe(SCHEMA_VERSION);
      });
    });

    await it('adds conversation_messages.client_id when migrating from v15 to v16', async () => {
      withDb((db) => {
        migrate(db);
        db.exec('ALTER TABLE conversation_messages DROP COLUMN client_id');
        db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '15')").run();

        migrate(db);

        const columns = (
          db.prepare('PRAGMA table_info(conversation_messages)').all() as Array<{ name: string }>
        ).map((c) => c.name);
        expect(columns.includes('client_id')).toBe(true);
      });
    });

    await it('throws IndexTooNewError when the database is newer than supported', async () => {
      withDb((db) => {
        db.exec('CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('schema_version', '999')").run();
        let thrown: IndexTooNewError | null = null;
        try {
          migrate(db);
        } catch (err) {
          if (err instanceof IndexTooNewError) thrown = err;
          else throw err;
        }
        expect(thrown).not.toBeNull();
        expect(thrown!.found).toBe(999);
        expect(thrown!.supported).toBe(SCHEMA_VERSION);
      });
    });

    await it('leaves an older index untouched for a development build on live data', async () => {
      withDb((db) => {
        migrate(db, true);
        db.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'").run();
        let thrown: unknown = null;
        try {
          migrate(db, true);
        } catch (err) {
          thrown = err;
        }
        expect(thrown instanceof IndexTooOldError).toBe(true);
        const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
        expect((row as { value: string }).value).toBe('1');
      });
    });

    await it('refuses the older index too when the first look at its version failed', async () => {
      withDb((db) => {
        migrate(db);
        db.prepare("UPDATE schema_meta SET value = '1' WHERE key = 'schema_version'").run();
        let looks = 0;
        const busyOnce = new Proxy(db, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown;
            if (typeof value !== 'function') return value;
            return (...args: unknown[]) => {
              if (key === 'prepare' && looks++ === 0) throw new Error('database is locked');
              return (value as (...a: unknown[]) => unknown).apply(target, args);
            };
          },
        });
        expect(() => migrate(busyOnce, true)).toThrow('live index is schema version 1');
        const row = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
        expect((row as { value: string }).value).toBe('1');
      });
    });
  });

  await describe('runIn', async () => {
    const remaining = (db: IndexDatabase): number =>
      Number((db.prepare('SELECT COUNT(*) AS n FROM t').get() as { n: number }).n);
    const seed = (db: IndexDatabase, count: number): string[] => {
      db.exec('CREATE TABLE t (id TEXT PRIMARY KEY, ns TEXT)');
      const ids = Array.from({ length: count }, (_, i) => `id${i}`);
      insertMany(
        db,
        'INSERT INTO t (id, ns)',
        ids.map((id) => [id, 'a']),
      );
      return ids;
    };

    for (const count of [0, 1, IN_CHUNK - 1, IN_CHUNK, IN_CHUNK + 1, IN_CHUNK * 2 + 1]) {
      await it(`deletes every id for ${count} ids around the chunk size`, async () => {
        withDb((db) => {
          const ids = seed(db, count + 5);
          runIn(db, (p) => `DELETE FROM t WHERE id IN (${p})`, ids.slice(0, count));
          expect(remaining(db)).toBe(5);
        });
      });
    }

    await it('binds the lead values before every chunk', async () => {
      withDb((db) => {
        const ids = seed(db, IN_CHUNK + 3);
        db.prepare("INSERT INTO t (id, ns) VALUES ('other', 'b')").run();
        runIn(db, (p) => `DELETE FROM t WHERE ns = ? AND id IN (${p})`, [...ids, 'other'], 'a');
        expect(remaining(db)).toBe(1);
      });
    });
  });

  await describe('the place of temporary files', async () => {
    await it('is the directory of the database, not the system partition', async () => {
      const env: NodeJS.ProcessEnv = {};
      keepTempFilesBeside('/home/me/.local/share/curlew/index.db', env);
      expect(env.SQLITE_TMPDIR).toBe('/home/me/.local/share/curlew');
    });

    await it("keeps the person's own choice, and the first database's", async () => {
      const env: NodeJS.ProcessEnv = { SQLITE_TMPDIR: '/mnt/big' };
      keepTempFilesBeside('/home/me/index.db', env);
      expect(env.SQLITE_TMPDIR).toBe('/mnt/big');
    });

    await it('stays open for a database in memory', async () => {
      const env: NodeJS.ProcessEnv = {};
      keepTempFilesBeside(':memory:', env);
      expect(env.SQLITE_TMPDIR).toBe(undefined);
    });
  });
};
