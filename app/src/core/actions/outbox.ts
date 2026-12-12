/**
 * The retry loop around one send (SMS roadmap step 4): the outbox rows say where a send stands,
 * this decides what happens next. Pure of clocks and I/O — the clock, the sleep, the database and
 * the single attempt are all injected — so the ladder is tested without waiting.
 *
 * Two callers drive the same `stepOutbox`:
 *
 *   - the sender (`sendQueued`): the window's send, which waits out the ladder in its own promise,
 *     so the pending bubble stays pending until the send is sent or given up;
 *   - the daemon (`drainOutbox`): rows whose sender is gone — a closed window, a crash, a restart —
 *     are picked up once they are overdue.
 *
 * They never send twice: an attempt needs a claim on the row (`claimOutbox`), a `sent` row is
 * answered from its stored result, and only a failure the modem reported as "not sent" (a
 * `transient` error) is retried. Every other failure ends the ladder at once.
 */

import {
  claimOutbox,
  enqueueOutbox,
  getOutboxEntry,
  overdueOutbox,
  planAfterFailure,
  pruneOutbox,
  RETRY_GIVE_UP_MS,
  scheduleOutboxRetry,
  settleOutboxFailed,
  settleOutboxSent,
} from '@curlew/store';
import { indexDbPath } from '@curlew/store';
import type { IndexDatabase } from '@curlew/store';
import { _, fmt } from '@curlew/protocol';
import { openIndex } from './index-sync.ts';
import type { SendParams, SendResult } from './send.ts';

/** The fields of a send that survive a process: what a retry needs, and nothing a test injects. */
export type OutboxRequest = Pick<
  SendParams,
  'accountId' | 'to' | 'text' | 'format' | 'frontend' | 'clientId'
>;

export interface OutboxDeps {
  /** Run `fn` with the index open; the database is not held across a wait. */
  withDb: <T>(fn: (db: IndexDatabase) => T) => T;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** ONE attempt, through the whole send path: paused check, account lookup, permit, modem. */
  attempt: (request: OutboxRequest) => Promise<SendResult>;
}

export type Step =
  | { kind: 'sent'; result: SendResult }
  | { kind: 'failed'; error: string }
  | { kind: 'wait'; at: number }
  | { kind: 'busy' };

/** The last try is made AT the deadline; a row woken later than this is stale and not sent. */
const STALE_TOLERANCE_MS = 60_000;
/** How often a waiter looks again when another process holds the attempt. */
export const OUTBOX_BUSY_POLL_MS = 5_000;
/** A row that is overdue by this much has no live waiter; the daemon takes it. */
export const OUTBOX_ORPHAN_GRACE_MS = 30_000;

export function isTransient(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { transient?: unknown }).transient === true;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function gaveUp(reason: string): string {
  return fmt(_('not sent — gave up after {minutes} minutes: {error}'), {
    minutes: Math.round(RETRY_GIVE_UP_MS / 60_000),
    error: reason,
  });
}

/** Do whatever is due for one row: nothing, one attempt, or the verdict. */
export async function stepOutbox(deps: OutboxDeps, clientId: string): Promise<Step> {
  const entry = deps.withDb((db) => getOutboxEntry(db, clientId));
  if (entry === null) return { kind: 'failed', error: _('the send is no longer queued') };
  if (entry.state === 'sent')
    return { kind: 'sent', result: JSON.parse(entry.resultJson ?? '{}') as SendResult };
  if (entry.state === 'failed') return { kind: 'failed', error: entry.error ?? _('not sent') };
  const start = deps.now();
  if (entry.nextTryAt > start) return { kind: 'wait', at: entry.nextTryAt };
  if (!deps.withDb((db) => claimOutbox(db, clientId, start))) return { kind: 'busy' };
  const failed = (error: string): Step => {
    deps.withDb((db) => settleOutboxFailed(db, clientId, error, deps.now()));
    return { kind: 'failed', error };
  };
  if (start > entry.firstTryAt + RETRY_GIVE_UP_MS + STALE_TOLERANCE_MS) {
    return failed(gaveUp(entry.error ?? _('the modem did not take it')));
  }
  let result: SendResult;
  try {
    result = await deps.attempt(JSON.parse(entry.requestJson) as OutboxRequest);
  } catch (error) {
    const reason = messageOf(error);
    if (!isTransient(error)) return failed(reason);
    const now = deps.now();
    const plan = planAfterFailure(entry.firstTryAt, entry.attempts + 1, now);
    if (plan.kind === 'give-up') return failed(gaveUp(reason));
    deps.withDb((db) => scheduleOutboxRetry(db, clientId, plan.at, reason, now));
    return { kind: 'wait', at: plan.at };
  }
  // The modem has it. Settle before anything else, so no later pass can send it again; one more
  // go if the index was busy, because an unsettled row would be tried again after its claim lapses.
  const json = JSON.stringify(result);
  try {
    deps.withDb((db) => settleOutboxSent(db, clientId, json, deps.now()));
  } catch {
    deps.withDb((db) => settleOutboxSent(db, clientId, json, deps.now()));
  }
  return { kind: 'sent', result };
}

/**
 * Queue a send and wait for its verdict: the result when the modem took it, a rejection with the
 * reason when it is refused or given up. The same client id again (the person's Retry) restarts a
 * failed send and answers a sent one without sending.
 */
export async function sendQueued(
  deps: OutboxDeps,
  request: OutboxRequest & { clientId: string },
): Promise<SendResult> {
  const stored: OutboxRequest = {
    accountId: request.accountId,
    to: request.to,
    clientId: request.clientId,
    frontend: request.frontend,
    ...(request.text === undefined ? {} : { text: request.text }),
    ...(request.format === undefined ? {} : { format: request.format }),
  };
  deps.withDb((db) =>
    enqueueOutbox(
      db,
      {
        clientId: request.clientId,
        backend: 'sms',
        accountId: request.accountId,
        target: request.to,
        requestJson: JSON.stringify(stored),
      },
      deps.now(),
    ),
  );
  for (;;) {
    const step = await stepOutbox(deps, request.clientId);
    if (step.kind === 'sent') return step.result;
    if (step.kind === 'failed') throw new Error(step.error);
    await deps.sleep(step.kind === 'busy' ? OUTBOX_BUSY_POLL_MS : Math.max(0, step.at - deps.now()));
  }
}

/** The daemon's pass: finish what a gone sender left behind. Returns how many rows it worked on. */
export async function drainOutbox(deps: OutboxDeps): Promise<number> {
  const rows = deps.withDb((db) => {
    pruneOutbox(db, deps.now());
    return overdueOutbox(db, deps.now(), OUTBOX_ORPHAN_GRACE_MS);
  });
  for (const row of rows) await stepOutbox(deps, row.clientId);
  return rows.length;
}

/**
 * The real clock and the real index for a sender's loop. The index is opened per call and closed
 * again, so no handle is held while the ladder waits.
 */
export function systemOutboxDeps(
  base: Pick<SendParams, 'dbPath' | 'configPath' | 'writeLogPath' | 'backend' | 'daemon'>,
  sendOnce: (params: SendParams) => Promise<SendResult>,
): OutboxDeps {
  const dbPath = base.dbPath ?? indexDbPath();
  return {
    withDb: (fn) => {
      const db = openIndex(dbPath);
      try {
        return fn(db);
      } finally {
        db.close();
      }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    attempt: (request) => sendOnce({ ...base, ...request, queue: false }),
  };
}
