import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getOutboxEntry, planAfterFailure, retryDelay, RETRY_GIVE_UP_MS } from '@curlew/store';
import type { IndexDatabase } from '@curlew/store';
import { SmsTransientError } from '@curlew/sms';
import { openIndex } from '../../../src/core/actions/index-sync.ts';
import {
  drainOutbox,
  OUTBOX_ORPHAN_GRACE_MS,
  sendQueued,
  stepOutbox,
  type OutboxDeps,
  type OutboxRequest,
} from '../../../src/core/actions/outbox.ts';
import type { SendResult } from '../../../src/core/actions/send.ts';

// The retry ladder of the SMS outbox, on an injected clock and a fake modem. Synthetic data only.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const START = Date.UTC(2026, 11, 12, 10, 0, 0);

function result(clientId: string, at: number): SendResult {
  return {
    backend: 'sms',
    target: 'modem/+49301234567',
    originId: `out-${clientId}`,
    sentAt: new Date(at).toISOString(),
    clientId,
  };
}

interface Harness {
  deps: OutboxDeps;
  clock: { now: number };
  /** Every attempt the fake modem saw: clock time and the client id. */
  attempts: Array<{ at: number; clientId: string }>;
  /** Modem answers, consumed in order; an empty list means it takes the text. */
  script: Array<'down' | 'refuse'>;
}

/** One "process": its own clock reading and attempt function over a shared index file. */
function harness(
  dbPath: string,
  clock: { now: number },
  script: Array<'down' | 'refuse'>,
  log: Harness['attempts'],
): Harness {
  const attempts = log;
  const deps: OutboxDeps = {
    withDb: <T>(fn: (db: IndexDatabase) => T): T => {
      const db = openIndex(dbPath);
      try {
        return fn(db);
      } finally {
        db.close();
      }
    },
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    attempt: async (request: OutboxRequest) => {
      const clientId = request.clientId ?? '';
      attempts.push({ at: clock.now, clientId });
      const next = script.shift();
      if (next === 'down') throw new SmsTransientError('the modem is busy');
      if (next === 'refuse')
        throw new Error('+49 30 1234567 is not an address the grant names — nothing was sent');
      return result(clientId, clock.now);
    },
  };
  return { deps, clock, attempts, script };
}

const REQUEST = { accountId: 'modem', to: '+49 30 1234567', text: 'on my way', frontend: 'window' as const };

export default async () => {
  await describe('the retry ladder', async () => {
    await it('doubles from 5 s and caps at 2 h', async () => {
      expect(retryDelay(1)).toBe(5 * SECOND);
      expect(retryDelay(2)).toBe(10 * SECOND);
      expect(retryDelay(3)).toBe(20 * SECOND);
      expect(retryDelay(12)).toBe(2 * 60 * MINUTE);
      expect(retryDelay(40)).toBe(2 * 60 * MINUTE);
    });

    await it('makes the last try at the 20-minute deadline and gives up after it', async () => {
      const plan = planAfterFailure(START, 9, START + 10 * MINUTE + 35 * SECOND);
      expect(plan.kind === 'retry' && plan.at).toBe(START + RETRY_GIVE_UP_MS);
      expect(planAfterFailure(START, 10, START + RETRY_GIVE_UP_MS).kind).toBe('give-up');
    });
  });

  await describe('the outbox', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'curlew-outbox-'));
    let n = 0;
    const fresh = () => join(dir, `index-${++n}.db`);

    await it('sends at once when the modem takes it, and stores the outcome', async () => {
      const path = fresh();
      const h = harness(path, { now: START }, [], []);
      const sent = await sendQueued(h.deps, { ...REQUEST, clientId: 'a' });
      expect(sent.originId).toBe('out-a');
      expect(h.attempts.length).toBe(1);
      expect(h.deps.withDb((db) => getOutboxEntry(db, 'a')?.state)).toBe('sent');
    });

    await it('retries on the 5 s, 10 s, 20 s ladder and then sends', async () => {
      const h = harness(fresh(), { now: START }, ['down', 'down', 'down'], []);
      await sendQueued(h.deps, { ...REQUEST, clientId: 'b' });
      expect(h.attempts.map((a) => (a.at - START) / SECOND).join(',')).toBe('0,5,15,35');
    });

    await it('gives up 20 minutes after the first try and offers Retry as a failed send', async () => {
      const script: Array<'down'> = Array.from({ length: 50 }, () => 'down');
      const h = harness(fresh(), { now: START }, script, []);
      let message = '';
      try {
        await sendQueued(h.deps, { ...REQUEST, clientId: 'c' });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message.length > 0).toBe(true);
      const last = h.attempts[h.attempts.length - 1]!;
      expect(last.at - START).toBe(RETRY_GIVE_UP_MS);
      expect(h.deps.withDb((db) => getOutboxEntry(db, 'c')?.state)).toBe('failed');
      // The person's Retry: same client id, the ladder starts over and the modem now answers.
      h.script.length = 0;
      h.clock.now += 5 * MINUTE;
      const again = await sendQueued(h.deps, { ...REQUEST, clientId: 'c' });
      expect(again.originId).toBe('out-c');
      expect(h.deps.withDb((db) => getOutboxEntry(db, 'c')?.firstTryAt)).toBe(h.clock.now);
    });

    await it('does not retry a refusal, such as an address the permit no longer names', async () => {
      const h = harness(fresh(), { now: START }, ['refuse'], []);
      let failed = false;
      try {
        await sendQueued(h.deps, { ...REQUEST, clientId: 'd' });
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      expect(h.attempts.length).toBe(1);
    });

    await it('never sends twice what the modem already reported sent', async () => {
      const h = harness(fresh(), { now: START }, [], []);
      await sendQueued(h.deps, { ...REQUEST, clientId: 'e' });
      const again = await sendQueued(h.deps, { ...REQUEST, clientId: 'e' });
      expect(again.originId).toBe('out-e');
      expect(h.attempts.length).toBe(1);
    });

    await it('does not take an attempt another process holds', async () => {
      const path = fresh();
      const first = harness(path, { now: START }, [], []);
      first.deps.withDb((db) => {
        // A live claim: the row is due and pending, but owned.
        db.prepare(
          `INSERT INTO send_outbox (client_id, backend, account_id, target, request_json, state,
             first_try_at, attempts, next_try_at, claimed_until, updated_at)
           VALUES ('f', 'sms', 'modem', 'x', '{}', 'pending', ?, 0, ?, ?, ?)`,
        ).run(START, START, START + MINUTE, START);
      });
      expect((await stepOutbox(first.deps, 'f')).kind).toBe('busy');
      expect(first.attempts.length).toBe(0);
    });

    await it('finishes after a daemon restart: the persisted ladder goes on from its stored start', async () => {
      const path = fresh();
      // Process one: the window's send. The modem is down, then the process dies mid-wait.
      const one = harness(path, { now: START }, ['down'], []);
      one.deps.withDb((db) => {
        db.prepare(
          `INSERT INTO send_outbox (client_id, backend, account_id, target, request_json, state,
             first_try_at, attempts, next_try_at, updated_at)
           VALUES ('g', 'sms', 'modem', ?, ?, 'pending', ?, 0, ?, ?)`,
        ).run(REQUEST.to, JSON.stringify({ ...REQUEST, clientId: 'g' }), START, START, START);
      });
      expect((await stepOutbox(one.deps, 'g')).kind).toBe('wait');
      const stored = one.deps.withDb((db) => getOutboxEntry(db, 'g'))!;
      expect(stored.attempts).toBe(1);
      expect(stored.firstTryAt).toBe(START);

      // Process two: a restarted daemon, a minute later (the sender's wake-up never came). Before
      // the grace has passed it leaves the row to its sender; after, it sends it.
      const two = harness(path, { now: stored.nextTryAt + OUTBOX_ORPHAN_GRACE_MS - 1 }, [], []);
      expect(await drainOutbox(two.deps)).toBe(0);
      two.clock.now = stored.nextTryAt + OUTBOX_ORPHAN_GRACE_MS;
      expect(await drainOutbox(two.deps)).toBe(1);
      expect(two.attempts.length).toBe(1);
      const done = two.deps.withDb((db) => getOutboxEntry(db, 'g'))!;
      expect(done.state).toBe('sent');
      expect(JSON.parse(done.resultJson ?? '{}').originId).toBe('out-g');
      // And a third pass has nothing left to send.
      expect(await drainOutbox(two.deps)).toBe(0);
      expect(two.attempts.length).toBe(1);
    });

    await it('does not send a text hours after its first try when the daemon only now comes back', async () => {
      const path = fresh();
      const h = harness(path, { now: START }, ['down'], []);
      h.deps.withDb((db) => {
        db.prepare(
          `INSERT INTO send_outbox (client_id, backend, account_id, target, request_json, state,
             first_try_at, attempts, next_try_at, updated_at)
           VALUES ('h', 'sms', 'modem', ?, ?, 'pending', ?, 1, ?, ?)`,
        ).run(REQUEST.to, JSON.stringify({ ...REQUEST, clientId: 'h' }), START, START + 5 * SECOND, START);
      });
      h.clock.now = START + 3 * 60 * MINUTE;
      await drainOutbox(h.deps);
      expect(h.attempts.length).toBe(0);
      expect(h.deps.withDb((db) => getOutboxEntry(db, 'h')?.state)).toBe('failed');
    });

    rmSync(dir, { recursive: true, force: true });
  });
};
