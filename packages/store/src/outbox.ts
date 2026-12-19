/**
 * The send outbox (schema v33): the sends whose first try failed in a way another try may fix.
 *
 * It is NOT the record of what happened (that stays the index's messages, ADR 0021 §1): a row
 * lives from the first try until the send is acknowledged, given up, or pruned. What it adds over
 * the window's in-memory pending state is that it survives a process: `first_try_at` and
 * `next_try_at` are stored, so a restarted daemon continues the ladder where it stood.
 *
 * Pure of clocks and timers: every function takes `now` (epoch ms), which is what lets the ladder
 * be tested without waiting.
 */

import type { IndexDatabase } from './db.ts';

/** First retry delay; each further failure doubles it. */
export const RETRY_FIRST_DELAY_MS = 5_000;
/** The longest single wait of the ladder. */
export const RETRY_MAX_DELAY_MS = 2 * 60 * 60 * 1000;
/** A send is given up this long after its first try. */
export const RETRY_GIVE_UP_MS = 20 * 60 * 1000;
/**
 * How long one process owns an attempt; a crashed owner frees the row when it lapses. Longer than
 * one attempt can take — a 15-part SMS waits up to 26 minutes for the network — because a claim
 * that lapses mid-attempt lets a second process send the same text again.
 */
export const OUTBOX_CLAIM_MS = 30 * 60 * 1000;
/** Settled rows are kept this long so a waiter can still read the outcome, then pruned. */
export const OUTBOX_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export type OutboxState = 'pending' | 'sent' | 'failed';

export interface OutboxEntry {
  clientId: string;
  backend: string;
  accountId: string;
  target: string;
  /** The send as asked for, JSON; the caller owns its shape. */
  requestJson: string;
  state: OutboxState;
  /** Epoch ms of the first try: the give-up deadline counts from here and it is never moved by a retry. */
  firstTryAt: number;
  attempts: number;
  nextTryAt: number;
  claimedUntil: number | null;
  error: string | null;
  /** The outcome of a `sent` row, JSON. */
  resultJson: string | null;
}

/** The wait after the n-th failed attempt (n ≥ 1): 5 s, 10 s, 20 s … capped at 2 h. */
export function retryDelay(failedAttempts: number): number {
  const n = Math.max(1, Math.floor(failedAttempts));
  return Math.min(RETRY_MAX_DELAY_MS, RETRY_FIRST_DELAY_MS * 2 ** Math.min(n - 1, 30));
}

export type RetryPlan = { kind: 'retry'; at: number } | { kind: 'give-up' };

/**
 * What to do after an attempt failed at `now`. The next try waits the ladder's delay but never
 * past the deadline: the last try is made AT the deadline, so a send is given up 20 minutes after
 * the first try, not earlier because the next doubling would have overshot.
 */
export function planAfterFailure(firstTryAt: number, failedAttempts: number, now: number): RetryPlan {
  const deadline = firstTryAt + RETRY_GIVE_UP_MS;
  if (now >= deadline) return { kind: 'give-up' };
  return { kind: 'retry', at: Math.min(now + retryDelay(failedAttempts), deadline) };
}

function fromRow(r: Record<string, unknown>): OutboxEntry {
  const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
  return {
    clientId: String(r.client_id),
    backend: String(r.backend),
    accountId: String(r.account_id),
    target: String(r.target),
    requestJson: String(r.request_json),
    state: String(r.state) as OutboxState,
    firstTryAt: Number(r.first_try_at),
    attempts: Number(r.attempts),
    nextTryAt: Number(r.next_try_at),
    claimedUntil: r.claimed_until === null || r.claimed_until === undefined ? null : Number(r.claimed_until),
    error: text(r.error),
    resultJson: text(r.result_json),
  };
}

export function getOutboxEntry(db: IndexDatabase, clientId: string): OutboxEntry | null {
  const row = db.prepare('SELECT * FROM send_outbox WHERE client_id = ?').get(clientId) as
    | Record<string, unknown>
    | undefined;
  return row === undefined ? null : fromRow(row);
}

export interface OutboxInput {
  clientId: string;
  backend: string;
  accountId: string;
  target: string;
  requestJson: string;
}

/**
 * Put a send in the outbox, or answer the row that is already there. A `failed` row is the person
 * pressing Retry: the ladder starts over (new `first_try_at`). A `pending` or `sent` row is left
 * as it is, so asking twice for the same client id never sends twice.
 */
export function enqueueOutbox(db: IndexDatabase, input: OutboxInput, now: number): OutboxEntry {
  const existing = getOutboxEntry(db, input.clientId);
  if (existing !== null && existing.state !== 'failed') return existing;
  if (existing === null) {
    db.prepare(
      `INSERT INTO send_outbox (client_id, backend, account_id, target, request_json, state,
         first_try_at, attempts, next_try_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, 0, ?, ?)`,
    ).run(input.clientId, input.backend, input.accountId, input.target, input.requestJson, now, now, now);
  } else {
    db.prepare(
      `UPDATE send_outbox SET request_json = ?, state = 'pending', first_try_at = ?, attempts = 0,
         next_try_at = ?, claimed_until = NULL, error = NULL, result_json = NULL, updated_at = ?
       WHERE client_id = ?`,
    ).run(input.requestJson, now, now, now, input.clientId);
  }
  return getOutboxEntry(db, input.clientId)!;
}

/** Take the attempt for this row; false when another process holds it, or the row is settled. */
export function claimOutbox(db: IndexDatabase, clientId: string, now: number): boolean {
  const result = db
    .prepare(
      `UPDATE send_outbox SET claimed_until = ?, updated_at = ?
       WHERE client_id = ? AND state = 'pending' AND (claimed_until IS NULL OR claimed_until <= ?)`,
    )
    .run(now + OUTBOX_CLAIM_MS, now, clientId, now);
  return Number(result.changes) > 0;
}

/** An attempt failed and the ladder goes on: the row waits for `at`, and the claim is released. */
export function scheduleOutboxRetry(db: IndexDatabase, clientId: string, at: number, error: string, now: number): void {
  db.prepare(
    `UPDATE send_outbox SET attempts = attempts + 1, next_try_at = ?, claimed_until = NULL,
       error = ?, updated_at = ? WHERE client_id = ? AND state = 'pending'`,
  ).run(at, error, now, clientId);
}

/** The modem took it. The row stays (state `sent`) so a waiter reads the outcome and nothing resends it. */
export function settleOutboxSent(db: IndexDatabase, clientId: string, resultJson: string, now: number): void {
  db.prepare(
    `UPDATE send_outbox SET state = 'sent', result_json = ?, claimed_until = NULL, error = NULL,
       attempts = attempts + 1, updated_at = ? WHERE client_id = ?`,
  ).run(resultJson, now, clientId);
}

/** Given up, or refused for good: the bubble shows "not sent" and offers Retry. */
export function settleOutboxFailed(db: IndexDatabase, clientId: string, error: string, now: number): void {
  db.prepare(
    `UPDATE send_outbox SET state = 'failed', claimed_until = NULL, error = ?, attempts = attempts + 1,
       updated_at = ? WHERE client_id = ?`,
  ).run(error, now, clientId);
}

/**
 * Pending rows nobody is waiting on: due for at least `graceMs`, and not claimed. A live waiter
 * (the window's send) wakes at `next_try_at` itself, so a row that is overdue by the grace is one
 * whose owner is gone — the restart case the daemon picks up.
 */
export function overdueOutbox(db: IndexDatabase, now: number, graceMs: number): OutboxEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM send_outbox WHERE state = 'pending' AND next_try_at <= ?
         AND (claimed_until IS NULL OR claimed_until <= ?) ORDER BY next_try_at`,
    )
    .all(now - graceMs, now) as Array<Record<string, unknown>>;
  return rows.map(fromRow);
}

export function pruneOutbox(db: IndexDatabase, now: number): void {
  db.prepare(`DELETE FROM send_outbox WHERE state != 'pending' AND updated_at < ?`).run(now - OUTBOX_KEEP_MS);
}
