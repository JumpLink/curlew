import { describe, expect, it } from '@gjsify/unit';

import type {
  BackendAccount,
  BackendManifest,
  ChatMessage,
  ChatPeer,
  DeliveryBackend,
  DeliveryEvent,
  DeliveryOutcome,
  DeliverySession,
} from '@curlew/protocol';
import { PLUGIN_API_VERSION } from '@curlew/protocol';
import type { DeliveryProgress } from '@curlew/store';
import type { IndexDatabase } from '@curlew/store';
import { chatConversationId, getConversation, receiveDeliveries, takeReceiveLease } from '@curlew/store';
import { freshDb } from './fixtures.ts';

/**
 * The follow-mode half of the receive engine, without a network: what a daemon needs and what a
 * `sync` never does — several accounts at once, a stop from outside, a reconnect after a dropped
 * socket, and a device that is gone for good. All data is synthetic.
 *
 * Time is injected, so a backoff that waits 5 s costs no wall clock here.
 */

const BACKEND = 'fakefollow';

const ANNA: ChatPeer = {
  remoteId: 'anna',
  displayName: 'Anna Example',
  addresses: [{ kind: 'phone', value: '+491510000001' }],
  bot: false,
};

function msg(id: string, seq: number, body: string): ChatMessage {
  return {
    remoteId: id,
    seq,
    sentAt: new Date(Date.UTC(2026, 0, 1, 12, 0, seq)).toISOString(),
    editedAt: null,
    sender: ANNA,
    fromSelf: false,
    text: body,
    hasAttachments: false,
    replyToRemoteId: null,
    threadRemoteId: null,
  };
}

const incoming = (chat: string, m: ChatMessage): DeliveryEvent => ({
  type: 'message',
  chatRemoteId: chat,
  chatKind: 'direct',
  message: m,
  seen: false,
});

/** A session the test drives: batches go in, the outcome and the end are the test's to decide. */
class ControllableSession implements DeliverySession {
  closeCalls = 0;
  private queue: DeliveryEvent[] = [];
  private waiters: Array<() => void> = [];
  private ended = false;
  private result: DeliveryOutcome = { caughtUp: false, error: null };

  /** Queue events the next `nextBatch()` hands out. */
  push(...events: DeliveryEvent[]): void {
    this.queue.push(...events);
    this.wake();
  }

  /** End the session the way the network would: `nextBatch()` resolves null. */
  end(outcome: DeliveryOutcome): void {
    this.result = outcome;
    this.ended = true;
    this.wake();
  }

  private wake(): void {
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  async nextBatch(): Promise<DeliveryEvent[] | null> {
    for (;;) {
      if (this.queue.length > 0) {
        const batch = this.queue;
        this.queue = [];
        return batch;
      }
      if (this.ended) return null;
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  outcome(): DeliveryOutcome {
    return this.result;
  }

  async close(): Promise<void> {
    // Idempotent, like both receivers: the store closes on abort and again in its finally.
    if (this.closeCalls > 0) return;
    this.closeCalls++;
    this.ended = true;
    this.wake();
  }
}

/** One delivery backend with the accounts and the sessions the test scripts. */
class FollowBackend implements DeliveryBackend {
  readonly manifest: BackendManifest = {
    name: BACKEND,
    displayName: 'Fake follow',
    pluginApi: PLUGIN_API_VERSION,
    capabilities: {
      edits: true,
      reactions: false,
      threads: false,
      readReceipts: true,
      groups: true,
      e2ee: true,
      subject: false,
      folders: false,
      attachments: true,
      attachmentsRead: false,
      replies: false,
      editsOwn: false,
      deletesOwn: false,
    },
    syncModel: 'delivery-only',
    native: false,
    addressKinds: ['phone'],
    terms: null,
  };
  readonly kind = 'delivery' as const;
  /** One per connect, in order. */
  readonly sessions: ControllableSession[] = [];
  readonly connects: string[] = [];

  private readonly accountIds: string[];

  constructor(accountIds: string[]) {
    this.accountIds = accountIds;
  }

  async listAccounts(): Promise<BackendAccount[]> {
    return this.accountIds.map((id) => ({ id, identity: id, provider: 'Fake' }));
  }

  async connect(accountId: string): Promise<DeliverySession> {
    this.connects.push(accountId);
    const session = new ControllableSession();
    this.sessions.push(session);
    return session;
  }

  /** The session an account is holding open right now — its most recent connect. */
  sessionOf(accountId: string): ControllableSession | null {
    for (let i = this.connects.length - 1; i >= 0; i--) {
      if (this.connects[i] === accountId) return this.sessions[i];
    }
    return null;
  }
}

/** Make statements whose SQL contains `needle` throw, `count` times — a busy index, say. */
function failStatements(db: IndexDatabase, needle: string, count: number): void {
  const prepare = db.prepare.bind(db);
  let seen = 0;
  (db as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
    if (sql.includes(needle) && seen < count) {
      seen++;
      throw new Error('database is locked');
    }
    return prepare(sql);
  }) as typeof db.prepare;
}

/** The lease row's holder, read straight from the table. */
function leaseHolder(db: IndexDatabase, accountId: string): string | null {
  const row = db
    .prepare('SELECT holder FROM receive_leases WHERE backend = ? AND account_id = ?')
    .get(BACKEND, accountId) as { holder?: unknown } | undefined;
  return row ? String(row.holder) : null;
}

/** Poll until `done` — the lease retry runs on a timer, not on a promise the test holds. */
async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (done()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 4));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 1));

/** Two ticks: one for the reconnect, one for the new connect to have happened. */
const settle = async () => {
  await tick();
  await tick();
};

export default async () => {
  await describe('receiveDeliveries in follow mode', async () => {
    await it('receives two accounts at once, and an abort closes both', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1', 'a-2']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        // Concurrent: the second account is already connected while the first is still open.
        expect(backend.connects.join(',')).toBe('a-1,a-2');
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('a1/1', 1, 'eins')));
        backend.sessionOf('a-2')?.push(incoming('d-anna', msg('a2/1', 1, 'zwei')));
        await settle();
        // The stop from outside: a stopped daemon is a successful run, not an error.
        controller.abort();
        const result = await received;
        expect(result.added).toBe(2);
        expect(result.errors).toBe(0);
        expect(result.failed).toBe(false);
        expect(result.accounts.length).toBe(2);
        expect(backend.sessions.every((s) => s.closeCalls === 1)).toBe(true);
        for (const account of ['a-1', 'a-2']) {
          const id = chatConversationId(BACKEND, account, 'd-anna');
          expect(getConversation(db, id)?.messages.length).toBe(1);
        }
        expect(
          progress
            .filter((p) => p.type === 'connected')
            .map((p) => `${p.backend}/${p.accountId}`)
            .join(','),
        ).toBe(`${BACKEND}/a-1,${BACKEND}/a-2`);
        expect(progress.filter((p) => p.type === 'stopped').length).toBe(2);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('keeps catch-up sequential — a sync reports per account', async () => {
      const db = freshDb();
      try {
        const backend = new FollowBackend(['a-1', 'a-2']);
        const received = receiveDeliveries(db, backend);
        await tick();
        // The first account's session is still open, so the second one has not been reached.
        expect(backend.connects.join(',')).toBe('a-1');
        backend.sessionOf('a-1')?.end({ caughtUp: true, error: null });
        await settle();
        expect(backend.connects.join(',')).toBe('a-1,a-2');
        backend.sessionOf('a-2')?.end({ caughtUp: true, error: null });
        const result = await received;
        expect(result.accounts.length).toBe(2);
        expect(result.errors).toBe(0);
        await received;
      } finally {
        db.close();
      }
    });

    await it('reconnects a session that ended in an error, doubling the wait', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      const waited: number[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: (ms) => {
            waited.push(ms);
            return Promise.resolve();
          },
          onProgress: (event) => progress.push(event),
        });
        await settle();
        backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'the connection closed' });
        await settle();
        backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'the connection closed' });
        await settle();
        // A follow session that ends on its own is a reconnect, not a stop: only the signal
        // (or a device the network dropped) ends the account.
        controller.abort();
        const result = await received;
        expect(result.errors).toBe(0);
        expect(backend.connects.length).toBe(3);
        expect(waited.join(',')).toBe('5000,10000');
        expect(
          progress
            .filter((p) => p.type === 'reconnect')
            .map((p) => (p.type === 'reconnect' ? p.delayMs : 0))
            .join(','),
        ).toBe('5000,10000');
        expect(progress.filter((p) => p.type === 'batch').length).toBe(0);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('caps the wait, and resets it after a session that lived past the cap', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const waited: number[] = [];
      let clock = 0;
      try {
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          now: () => new Date(clock),
          sleep: (ms) => {
            waited.push(ms);
            return Promise.resolve();
          },
        });
        await settle();
        for (const _step of [0, 0, 0, 0, 0, 0, 0]) {
          backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'the connection closed' });
          await settle();
        }
        // This one stays connected longer than the cap: the network is up, so the wait starts over.
        clock += 6 * 60_000;
        backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'the connection closed' });
        await settle();
        controller.abort();
        await received;
        expect(waited.join(',')).toBe('5000,10000,20000,40000,80000,160000,300000,5000');
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('starts the wait over after a session that was up for a while, and says why it ended', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      const waited: number[] = [];
      let clock = 0;
      try {
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          now: () => new Date(clock),
          sleep: (ms) => {
            waited.push(ms);
            return Promise.resolve();
          },
          onProgress: (event) => progress.push(event),
        });
        await settle();
        for (const _step of [0, 0, 0]) {
          backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'the connection closed' });
          await settle();
        }
        // Up for a minute: far short of the cap, but a working connection all the same.
        clock += 60_000;
        backend
          .sessionOf('a-1')
          ?.end({ caughtUp: false, error: 'the Signal connection closed: ConnectedElsewhere' });
        await settle();
        controller.abort();
        await received;
        expect(waited.join(',')).toBe('5000,10000,20000,5000');
        const reasons = progress.flatMap((p) => (p.type === 'reconnect' ? [p.reason] : []));
        expect(reasons[0]).toBe('the connection closed');
        expect(reasons[3]).toBe('the Signal connection closed: ConnectedElsewhere');
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('a failed connect says why in the reconnect, in a form that cannot leak a peer', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        // A Baileys/libsignal error can carry a JID or a number in its MESSAGE. Only the name and
        // the code are structural, so only they are logged.
        const leaking = Object.assign(new Error('socket closed by 491510000001@lid'), {
          code: 'ECONNRESET',
        });
        let attempts = 0;
        const backend: DeliveryBackend = {
          manifest: new FollowBackend([]).manifest,
          kind: 'delivery',
          listAccounts: async () => [{ id: 'a-1', identity: 'a-1', provider: 'Fake' }],
          connect: async () => {
            attempts++;
            if (attempts === 1) throw leaking;
            return new ControllableSession();
          },
        };
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: () => Promise.resolve(),
          onProgress: (event) => progress.push(event),
        });
        await settle();
        const reconnects = progress.filter((p) => p.type === 'reconnect');
        expect(reconnects.length).toBe(1);
        expect(reconnects[0]?.type === 'reconnect' ? reconnects[0].reason : null).toBe('Error/ECONNRESET');
        expect(JSON.stringify(progress).includes('491510000001')).toBe(false);
        controller.abort();
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('says WHAT is not a function when a connect dies on a missing method', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        // A TypeError from a connect is OUR bug, not the network's: a method the runtime does
        // not have. Its message names a property, never a peer — and without it the log line
        // reads "reconnect in 5000 ms (attempt 1, TypeError)", which says nothing at all. This
        // one cost an afternoon: the missing method was Buffer.prototype.writeUint8.
        const missing = new TypeError('z.writeUint8 is not a function');
        let attempts = 0;
        const backend: DeliveryBackend = {
          manifest: new FollowBackend([]).manifest,
          kind: 'delivery',
          listAccounts: async () => [{ id: 'a-1', identity: 'a-1', provider: 'Fake' }],
          connect: async () => {
            attempts++;
            if (attempts === 1) throw missing;
            return new ControllableSession();
          },
        };
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: () => Promise.resolve(),
          onProgress: (event) => progress.push(event),
        });
        await settle();
        const reconnects = progress.filter((p) => p.type === 'reconnect');
        expect(reconnects.length).toBe(1);
        expect(reconnects[0]?.type === 'reconnect' ? reconnects[0].reason : null).toBe(
          'TypeError: z.writeUint8 is not a function',
        );
        controller.abort();
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('logs the reason a backend vouches for, and only that one', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        // A modem without a SIM waited two hours and logged `SmsTransientError` thirty times (#627).
        const noSim = Object.assign(new Error('to 491510000001: no SIM'), {
          name: 'SmsTransientError',
          logReason: 'No SIM card in the modem',
        });
        let attempts = 0;
        const backend: DeliveryBackend = {
          manifest: new FollowBackend([]).manifest,
          kind: 'delivery',
          listAccounts: async () => [{ id: 'a-1', identity: 'a-1', provider: 'Fake' }],
          connect: async () => {
            attempts++;
            if (attempts === 1) throw noSim;
            return new ControllableSession();
          },
        };
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: () => Promise.resolve(),
          onProgress: (event) => progress.push(event),
        });
        await settle();
        const reconnects = progress.filter((p) => p.type === 'reconnect');
        expect(reconnects[0]?.type === 'reconnect' ? reconnects[0].reason : null).toBe(
          'SmsTransientError: No SIM card in the modem',
        );
        expect(JSON.stringify(progress).includes('491510000001')).toBe(false);
        controller.abort();
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('cuts a backoff short when the backend hints a connect may work, never below the floor', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const waited: number[] = [];
      try {
        let attempts = 0;
        let hint: (() => void) | null = null;
        const hintSignals: AbortSignal[] = [];
        const backend: DeliveryBackend = {
          manifest: new FollowBackend([]).manifest,
          kind: 'delivery',
          listAccounts: async () => [{ id: 'a-1', identity: 'a-1', provider: 'Fake' }],
          connect: async () => {
            attempts++;
            if (attempts <= 2) throw new Error('the modem is not there');
            return new ControllableSession();
          },
          whenMayConnect: (_accountId, signal) => {
            hintSignals.push(signal);
            return new Promise<void>((resolve) => {
              hint = resolve;
            });
          },
        };
        // The first wait and the floor of the second pass at once; the rest of the second wait
        // only ends when the run stops, so only the hint can end it.
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: (ms) => {
            waited.push(ms);
            return waited.length <= 2 ? Promise.resolve() : new Promise<void>(() => undefined);
          },
        });
        await settle();
        // The first wait is the floor itself: no hint is asked for.
        expect(waited.join(',')).toBe('5000,5000,5000');
        expect(hintSignals.length).toBe(1);
        expect(attempts).toBe(2);
        (hint as (() => void) | null)?.();
        await settle();
        expect(attempts).toBe(3);
        expect(hintSignals[0]?.aborted).toBe(true);
        controller.abort();
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('follows an account that shows up after the run started, once the backend hints it', async () => {
      const db = freshDb();
      const controller = new AbortController();
      try {
        // A daemon started at boot, before the modem was probed: no account at first (#629).
        const ids: string[] = [];
        const backend = new FollowBackend(ids);
        const hints: Array<() => void> = [];
        const watched: AbortSignal[] = [];
        Object.assign(backend, {
          listAccounts: async () => ids.map((id) => ({ id, identity: id, provider: 'Fake' })),
          // Never settles on abort, like the SMS watcher: the run must end anyway.
          whenAccountsMayChange: (signal: AbortSignal) => {
            watched.push(signal);
            return new Promise<void>((resolve) => hints.push(resolve));
          },
        });
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: () => Promise.resolve(),
        });
        await settle();
        expect(backend.connects.length).toBe(0);
        ids.push('modem');
        hints.shift()?.();
        await settle();
        await settle();
        expect(backend.connects).toStrictEqual(['modem']);
        // A second hint lists the same account: it is not started twice.
        hints.shift()?.();
        await settle();
        await settle();
        expect(backend.connects).toStrictEqual(['modem']);
        controller.abort();
        const result = await received;
        expect(result.accounts.map((a) => a.accountId)).toStrictEqual(['modem']);
        expect(watched.every((s) => s === controller.signal)).toBe(true);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('stops watching the account list when the hint rejects, and keeps what it follows', async () => {
      const db = freshDb();
      const controller = new AbortController();
      try {
        const backend = new FollowBackend(['a-1']);
        let asked = 0;
        Object.assign(backend, {
          whenAccountsMayChange: async () => {
            asked++;
            throw new Error('nothing to watch');
          },
        });
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: () => Promise.resolve(),
        });
        await settle();
        await settle();
        expect(asked).toBe(1);
        expect(backend.connects).toStrictEqual(['a-1']);
        controller.abort();
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('keeps a peer out of the reason even when the runtime error type carries one', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        // The same TypeError, but with a JID where the property name would be. A message that is
        // not shaped like "<something> is not a function" is not a missing-method report, so it
        // is not a message this may log.
        const leaking = new TypeError('cannot read sender of 491510000001@lid');
        let attempts = 0;
        const backend: DeliveryBackend = {
          manifest: new FollowBackend([]).manifest,
          kind: 'delivery',
          listAccounts: async () => [{ id: 'a-1', identity: 'a-1', provider: 'Fake' }],
          connect: async () => {
            attempts++;
            if (attempts === 1) throw leaking;
            return new ControllableSession();
          },
        };
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: () => Promise.resolve(),
          onProgress: (event) => progress.push(event),
        });
        await settle();
        const reconnects = progress.filter((p) => p.type === 'reconnect');
        expect(reconnects[0]?.type === 'reconnect' ? reconnects[0].reason : null).toBe('TypeError');
        expect(JSON.stringify(progress).includes('491510000001')).toBe(false);
        controller.abort();
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('does not retry a device the network no longer knows', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      const waited: number[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          sleep: (ms) => {
            waited.push(ms);
            return Promise.resolve();
          },
          onProgress: (event) => progress.push(event),
        });
        await settle();
        backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'logged out', loggedOut: true });
        const result = await received;
        expect(backend.connects.length).toBe(1);
        expect(waited.length).toBe(0);
        expect(result.accounts[0].loggedOut).toBe(true);
        expect(progress.filter((p) => p.type === 'logged-out').length).toBe(1);
        expect(progress.filter((p) => p.type === 'reconnect').length).toBe(0);
      } finally {
        controller.abort();
        db.close();
      }
    });
  });

  await describe('a write that fails', async () => {
    await it('a lease that cannot be dropped does not reject the run', async () => {
      const db = freshDb();
      const controller = new AbortController();
      try {
        const backend = new FollowBackend(['a-1', 'a-2']);
        failStatements(db, 'DELETE FROM receive_leases', 2);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
        });
        await settle();
        controller.abort();
        // Nothing in a `finally` may reject: the other loops are still writing when one account
        // drops its lease, and a rejection here would close the index under them.
        const result = await received;
        expect(result.accounts.length).toBe(2);
        expect(
          result.accounts
            .map((a) => a.accountId)
            .sort()
            .join(','),
        ).toBe('a-1,a-2');
        // An undroppable lease expires by itself, so this is a "left behind", not a failure.
        expect(result.errors).toBe(0);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('an account whose bookkeeping write fails is reported, not thrown', async () => {
      const db = freshDb();
      try {
        const backend = new FollowBackend(['a-1', 'a-2']);
        failStatements(db, 'INSERT INTO accounts', 1);
        const received = receiveDeliveries(db, backend, { holder: 'pid-sync' });
        await settle();
        // The other account is unaffected: a busy index on one row is not the end of the run.
        expect(backend.connects.join(',')).toBe('a-2');
        backend.sessionOf('a-2')?.end({ caughtUp: true, error: null });
        const result = await received;
        const failed = result.accounts.find((a) => a.accountId === 'a-1');
        expect((failed?.error ?? '').includes('database is locked')).toBe(true);
        expect(result.accounts.filter((a) => a.error === null).length).toBe(1);
        expect(result.failed).toBe(false);
      } finally {
        db.close();
      }
    });
  });

  await describe('the lease heartbeat', async () => {
    await it('a busy index on one tick is not a lost lease — the next tick retries', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        failStatements(db, 'UPDATE receive_leases', 1);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('a1/1', 1, 'eins')));
        await settle();
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        // The throwing tick is not a loss: nobody necessarily holds the lease, the account keeps
        // receiving, and no error is reported.
        expect(progress.filter((p) => p.type === 'lease-unrefreshable').length).toBe(0);
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('a1/2', 2, 'zwei')));
        await settle();
        controller.abort();
        const result = await received;
        expect(result.added).toBe(2);
        expect(result.errors).toBe(0);
        expect(backend.connects.length).toBe(1);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('two busy ticks stop the account before the lease can go stale, and it takes it back', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        failStatements(db, 'UPDATE receive_leases', 2);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        // A write transaction that outlasts two heartbeats is not a hiccup: this account stops
        // before its lease can look stale and a `sync` could take it under a live socket.
        await until(
          () => progress.some((p) => p.type === 'lease-unrefreshable'),
          'the account to give up its lease',
        );
        // …and takes the account back as soon as it can: the wait-for-lease path is the same one.
        await until(() => backend.connects.length === 2, 'the account to reconnect');
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('a1/1', 1, 'eins')));
        await settle();
        controller.abort();
        const result = await received;
        expect(result.added).toBe(1);
        expect(result.errors).toBe(0);
        expect(leaseHolder(db, 'a-1')).toBe(null);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('takes the lease back even when aborted by lease-unrefreshable during reconnect sleep', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      let releaseSleep: (() => void) | undefined;
      try {
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
          sleep: () =>
            new Promise<void>((resolve) => {
              releaseSleep = resolve;
            }),
          onProgress: (event) => progress.push(event),
        });
        await settle();
        // End the first session to enter reconnect backoff sleep
        backend.sessionOf('a-1')?.end({ caughtUp: false, error: 'connection dropped' });
        await until(
          () => progress.some((p) => p.type === 'reconnect'),
          'the account to enter reconnect backoff',
        );

        // Fail 2 heartbeats while sleeping in reconnect backoff
        failStatements(db, 'UPDATE receive_leases', 2);
        await until(
          () => progress.some((p) => p.type === 'lease-unrefreshable'),
          'the heartbeat to trigger lease-unrefreshable during backoff',
        );

        // Wake up from sleep (or if sleep was already resolved/aborted)
        releaseSleep?.();

        // The account should retake the lease and connect again
        await until(() => backend.connects.length === 2, 'the account to retake lease and reconnect');
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('a1/1', 1, 'eins')));
        await settle();
        controller.abort();
        const result = await received;
        expect(result.added).toBe(1);
        expect(result.errors).toBe(0);
        expect(leaseHolder(db, 'a-1')).toBe(null);
      } finally {
        controller.abort();
        releaseSleep?.();
        db.close();
      }
    });
  });

  await describe('stopping from outside', async () => {
    /** A backend whose connect never answers until the test says so. */
    function pendingConnect(connect: () => Promise<DeliverySession>): DeliveryBackend {
      return {
        manifest: new FollowBackend([]).manifest,
        kind: 'delivery',
        listAccounts: async () => [{ id: 'a-1', identity: 'a-1', provider: 'Fake' }],
        connect,
      };
    }

    await it('stops waiting for a connect that never answers, and closes the late session', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const late = new ControllableSession();
      let arrive: () => void = () => {};
      const connecting = new Promise<DeliverySession>((resolve) => {
        arrive = () => resolve(late);
      });
      try {
        const backend = pendingConnect(() => connecting);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
        });
        await settle();
        // SIGTERM while the socket is still being opened — the case that hangs today, because the
        // abort listener is attached only after `connect` resolves.
        controller.abort();
        const result = await received;
        expect(result.accounts[0].batches).toBe(0);
        expect(result.errors).toBe(0);
        // A session that arrives after the run ended must not stay open on the network.
        arrive();
        await settle();
        expect(late.closeCalls).toBe(1);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('a session that arrives just after the abort is closed at once', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const late = new ControllableSession();
      let arrive: () => void = () => {};
      const connecting = new Promise<DeliverySession>((resolve) => {
        arrive = () => resolve(late);
      });
      try {
        const backend = pendingConnect(() => connecting);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
        });
        await settle();
        arrive();
        controller.abort();
        const result = await received;
        expect(result.accounts[0].batches).toBe(0);
        await settle();
        expect(late.closeCalls).toBe(1);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('takes no lease at all when the run was already stopped', async () => {
      const db = freshDb();
      const controller = new AbortController();
      controller.abort();
      try {
        const backend = new FollowBackend(['a-1']);
        const result = await receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
        });
        expect(backend.connects.length).toBe(0);
        expect(leaseHolder(db, 'a-1')).toBe(null);
        expect(result.errors).toBe(0);
      } finally {
        db.close();
      }
    });
  });

  await describe('the lease between a daemon and a sync', async () => {
    await it('a follow run holds the lease, heartbeats it, and drops it on stop', async () => {
      const db = freshDb();
      const controller = new AbortController();
      try {
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
        });
        await settle();
        expect(leaseHolder(db, 'a-1')).toBe('pid-daemon');
        const first = db
          .prepare('SELECT heartbeat_at FROM receive_leases WHERE backend = ? AND account_id = ?')
          .get(BACKEND, 'a-1') as { heartbeat_at: string };
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        const second = db
          .prepare('SELECT heartbeat_at FROM receive_leases WHERE backend = ? AND account_id = ?')
          .get(BACKEND, 'a-1') as { heartbeat_at: string };
        // The heartbeat keeps the lease alive, and a run that never refreshes would not.
        expect(second.heartbeat_at > first.heartbeat_at).toBe(true);
        controller.abort();
        await received;
        // Stopped: nothing is held any more, so the next `sync` receives this account.
        expect(leaseHolder(db, 'a-1')).toBe(null);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('a daemon waits for a lease another daemon holds, then receives it', async () => {
      const db = freshDb();
      const first = new AbortController();
      const second = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        const running = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: first.signal,
          holder: 'pid-1',
        });
        await settle();
        const other = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: second.signal,
          holder: 'pid-2',
          leaseIntervalMs: 5,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        // The second daemon must NOT give the account up: it waits, and says who it waits for.
        expect(progress.filter((p) => p.type === 'lease-waiting').length).toBe(1);
        expect(backend.connects.length).toBe(1);
        // When the first one stops, the second takes the lease and connects.
        first.abort();
        await running;
        await until(() => backend.connects.length === 2, 'the waiting daemon to take the lease');
        expect(backend.connects.join(',')).toBe('a-1,a-1');
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('a2/1', 1, 'zwei')));
        await settle();
        second.abort();
        const waited = await other;
        expect(waited.added).toBe(1);
        expect(waited.accounts[0].heldBy).toBeUndefined();
        expect(waited.errors).toBe(0);
      } finally {
        first.abort();
        second.abort();
        db.close();
      }
    });

    await it('a daemon whose lease is taken over waits, then takes the account back', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        const following = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        expect(backend.connects.length).toBe(1);
        // Somebody else writes the row: the daemon's next heartbeat finds the account taken.
        db.prepare(
          `UPDATE receive_leases SET holder = 'pid-other', expires_at = '2999-01-01T00:00:00.000Z'
             WHERE backend = ? AND account_id = ?`,
        ).run(BACKEND, 'a-1');
        await until(() => progress.some((p) => p.type === 'lease-lost'), 'the daemon to see the lease gone');
        await until(
          () => progress.some((p) => p.type === 'lease-waiting'),
          'the daemon to wait for the lease instead of giving the account up',
        );
        // The session closed with the lease: two receivers would split the copy.
        expect(backend.connects.length).toBe(1);
        // The other holder lets go — the daemon takes the account back and receives again.
        db.prepare('DELETE FROM receive_leases WHERE backend = ? AND account_id = ?').run(BACKEND, 'a-1');
        await until(() => backend.connects.length === 2, 'the daemon to take the lease back');
        expect(leaseHolder(db, 'a-1')).toBe('pid-daemon');
        backend.sessionOf('a-1')?.push(incoming('d-anna', msg('b1/1', 1, 'eins')));
        await settle();
        controller.abort();
        const result = await following;
        expect(result.added).toBe(1);
        expect(result.errors).toBe(0);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it("the daemon's own pull sync stands down and leaves the daemon's lease alone", async () => {
      const db = freshDb();
      const controller = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        const following = receiveDeliveries(db, backend, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        // `indexSync` on the daemon's timer: same process, its own holder (`sync-<pid>`). Under
        // the bare pid it read the live lease as its own, took it and deleted the row on the way out.
        const pull = await receiveDeliveries(db, new FollowBackend(['a-1']), { holder: 'sync-pid-daemon' });
        expect(pull.accounts[0].heldBy).toBe('pid-daemon');
        expect(leaseHolder(db, 'a-1')).toBe('pid-daemon');
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(progress.some((p) => p.type === 'lease-lost')).toBe(false);
        expect(backend.connects.length).toBe(1);
        controller.abort();
        await following;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('a sync that holds the lease keeps a starting daemon off the account', async () => {
      const db = freshDb();
      const sync = new AbortController();
      const daemon = new AbortController();
      const progress: DeliveryProgress[] = [];
      try {
        // A catch-up run that is mid-account: it holds the lease, and a daemon may not join it.
        const syncBackend = new FollowBackend(['a-1']);
        const syncing = receiveDeliveries(db, syncBackend, {
          holder: 'pid-sync',
          signal: sync.signal,
          leaseIntervalMs: 5,
        });
        await settle();
        expect(leaseHolder(db, 'a-1')).toBe('pid-sync');
        const daemonBackend = new FollowBackend(['a-1']);
        const following = receiveDeliveries(db, daemonBackend, {
          mode: 'follow',
          signal: daemon.signal,
          holder: 'pid-daemon',
          leaseIntervalMs: 5,
          onProgress: (event) => progress.push(event),
        });
        await settle();
        expect(daemonBackend.connects.length).toBe(0);
        expect(progress.filter((p) => p.type === 'lease-waiting').length).toBe(1);
        // The sync finishes and drops the lease — the daemon then takes over and receives.
        syncBackend.sessionOf('a-1')?.push(incoming('d-anna', msg('s1/1', 1, 'eins')));
        await settle();
        syncBackend.sessionOf('a-1')?.end({ caughtUp: true, error: null });
        const synced = await syncing;
        expect(synced.added).toBe(1);
        await until(() => daemonBackend.connects.length === 1, 'the daemon to take the lease');
        expect(daemonBackend.connects.join(',')).toBe('a-1');
        daemonBackend.sessionOf('a-1')?.push(incoming('d-anna', msg('d1/1', 1, 'zwei')));
        await settle();
        daemon.abort();
        const followed = await following;
        expect(followed.added).toBe(1);
        expect(followed.errors).toBe(0);
      } finally {
        sync.abort();
        daemon.abort();
        db.close();
      }
    });

    await it('the holder says when its lease expires, not the taker', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const T0 = new Date('2026-09-29T10:00:00.000Z');
      const at = (seconds: number) => () => new Date(T0.getTime() + seconds * 1_000);
      try {
        // pid-1 refreshes every 60 s, so its lease is good for 3 × 60 s. Its clock is frozen: the
        // 60 s heartbeat never fires in a test and the row keeps its first stamps.
        const daemon = new FollowBackend(['a-1']);
        const running = receiveDeliveries(db, daemon, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-1',
          leaseIntervalMs: 60_000,
          now: () => T0,
        });
        await settle();
        // A taker that refreshes every 10 s — it judges freshness with a 30 s window, so at +70 s
        // it would declare a lease that is good for 180 s dead. It does not get to decide: the
        // holder wrote when its own lease expires, and the taker only compares a time.
        const early = new FollowBackend(['a-1']);
        const earlyRun = receiveDeliveries(db, early, {
          holder: 'pid-2',
          leaseIntervalMs: 10_000,
          now: at(70),
        });
        await settle();
        // Ended either way, so a takeover shows up as a failed assertion and not as a hang.
        early.sessionOf('a-1')?.end({ caughtUp: true, error: null });
        await earlyRun;
        expect(early.connects.length).toBe(0);
        expect(leaseHolder(db, 'a-1')).toBe('pid-1');
        // After the holder's OWN expiry (+180 s) it is a crashed holder and is taken over.
        const late = new FollowBackend(['a-1']);
        const lateRun = receiveDeliveries(db, late, {
          holder: 'pid-3',
          leaseIntervalMs: 10_000,
          now: at(181),
        });
        await settle();
        expect(late.connects.join(',')).toBe('a-1');
        expect(leaseHolder(db, 'a-1')).toBe('pid-3');
        late.sessionOf('a-1')?.end({ caughtUp: true, error: null });
        controller.abort();
        await Promise.all([running, lateRun]);
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('measures the stale window from the refresh interval, not a fixed 90 s', async () => {
      const db = freshDb();
      const controller = new AbortController();
      const T0 = new Date('2026-09-29T10:00:00.000Z');
      try {
        // A holder that refreshes every 100 s — SLOWER than a fixed 3 × 30 s window. At 95 s its
        // row looks stale to anyone with the hard-coded window, while the holder has not missed a
        // single refresh: the account would be taken from a live receiver.
        const daemon = new FollowBackend(['a-1']);
        const running = receiveDeliveries(db, daemon, {
          mode: 'follow',
          signal: controller.signal,
          holder: 'pid-1',
          leaseIntervalMs: 100_000,
          // Frozen: the 100 s heartbeat never fires in a test, so the row keeps its first stamp.
          now: () => T0,
        });
        await settle();
        const sync = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, sync, {
          holder: 'pid-2',
          leaseIntervalMs: 100_000,
          now: () => new Date(T0.getTime() + 95_000),
        });
        await settle();
        expect(sync.connects.length).toBe(0);
        expect(leaseHolder(db, 'a-1')).toBe('pid-1');
        controller.abort();
        await running;
        await received;
      } finally {
        controller.abort();
        db.close();
      }
    });

    await it('a sync that cannot take the lease because the index is busy says exactly that', async () => {
      const db = freshDb();
      const progress: DeliveryProgress[] = [];
      try {
        const backend = new FollowBackend(['a-1']);
        failStatements(db, 'INSERT OR REPLACE INTO receive_leases', 1);
        const result = await receiveDeliveries(db, backend, {
          holder: 'pid-sync',
          onProgress: (event) => progress.push(event),
        });
        const account = result.accounts[0];
        // Not "received by the running daemon": nobody holds anything, the index was busy.
        expect(account.indexBusy).toBe(true);
        expect(account.heldBy).toBeUndefined();
        expect(backend.connects.length).toBe(0);
        expect(result.errors).toBe(0);
        expect(result.failed).toBe(false);
        expect(progress.filter((p) => p.type === 'lease-busy').length).toBe(1);
        expect(progress.filter((p) => p.type === 'lease-held').length).toBe(0);
      } finally {
        db.close();
      }
    });

    await it('a sync skips the account a daemon holds, and says so without failing', async () => {
      const db = freshDb();
      try {
        takeReceiveLease(db, BACKEND, 'a-1', 'pid-daemon', new Date());
        const backend = new FollowBackend(['a-1', 'a-2']);
        const received = receiveDeliveries(db, backend, { holder: 'pid-sync' });
        await settle();
        // The held account is left alone; the other one is received.
        expect(backend.connects.join(',')).toBe('a-2');
        backend.sessionOf('a-2')?.push(incoming('d-anna', msg('a2/1', 1, 'zwei')));
        await settle();
        backend.sessionOf('a-2')?.end({ caughtUp: true, error: null });
        const result = await received;
        expect(result.added).toBe(1);
        expect(result.accounts.map((a) => `${a.accountId}:${a.heldBy ?? 'received'}`).join(',')).toBe(
          'a-1:pid-daemon,a-2:received',
        );
        expect(result.errors).toBe(0);
        expect(result.failed).toBe(false);
        // The lease is left exactly as it was found.
        expect(leaseHolder(db, 'a-1')).toBe('pid-daemon');
      } finally {
        db.close();
      }
    });

    await it('a sync takes over a lease whose holder died', async () => {
      const db = freshDb();
      try {
        takeReceiveLease(db, BACKEND, 'a-1', 'pid-dead', new Date(Date.now() - 10 * 60_000));
        const backend = new FollowBackend(['a-1']);
        const received = receiveDeliveries(db, backend);
        await settle();
        expect(backend.connects.join(',')).toBe('a-1');
        backend.sessionOf('a-1')?.end({ caughtUp: true, error: null });
        const result = await received;
        expect(result.accounts[0].heldBy).toBeUndefined();
        expect(result.errors).toBe(0);
      } finally {
        db.close();
      }
    });
  });
};
