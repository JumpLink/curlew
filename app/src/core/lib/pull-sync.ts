/**
 * The periodic pull sync — mail and the pull-model chats, on a timer owned by whichever process
 * is already running (ADR 0002 §8): `curlew daemon` where there is a background service, the
 * window itself where there is none. A GUI-only install (Flatpak, a phone, Windows, macOS) has
 * no terminal to type `curlew sync` into and no timer unless somebody installed one by hand.
 *
 * The ticker is here, shared, because the rules it implements are the same for both hosts and
 * most are about never having two index writers:
 *
 *   - one tick at a time. A tick that arrives while the previous one is still going is SKIPPED,
 *     not queued: a sync of several mail accounts can outlast the interval, and a queue would
 *     collect ticks and then run them back to back forever.
 *   - a nudge (the device woke up, the network is back, the keyring was unlocked) runs a sync early
 *     when one is due by the clock on the wall, or when the last one failed. The timer cannot do
 *     that: it stands still while the device sleeps.
 *   - the stop waits for a tick in flight. `db.close()` under a running sync tears the handle out
 *     from under a run that is mid-batch, and that batch is a write that was already fetched.
 *     It does not wait for ever: a sync that hangs would hold the stop until systemd kills the
 *     process, with the rest of the shutdown undone.
 *
 * Across processes the lock is the index-writer lease (`withIndexLease`), not this ticker: a
 * `curlew sync` typed by hand — or the `curlew-sync.timer` of an older install — stands down for
 * the tick and the tick stands down for it.
 */

import { errText } from '@curlew/protocol';

/**
 * How often the pull sync runs — the interval `contrib/systemd/curlew-sync.timer` used, because
 * that is what it replaces for a GUI-only install. A constant and not a config key: the number
 * that matters to a person is "mail arrives by itself", and a key would be a second place to look
 * when it does not.
 */
export const PULL_SYNC_INTERVAL_MS = 15 * 60_000;

/**
 * How long after start the first pull sync runs. Not immediately: the delivery connections and
 * the follow loops are coming up in the same seconds, and a mail sync of several accounts holds
 * the index's write path for minutes — the live sessions get the index first.
 */
export const PULL_SYNC_START_DELAY_MS = 20_000;

/**
 * How long a stop waits for a sync in flight. Well under systemd's 90 s, because the last rebuild
 * comes after it. What a cut-off sync did not write is fetched again by the next one.
 */
export const PULL_SYNC_STOP_LIMIT_MS = 30_000;

/** From a nudge to its sync: a network that just came up may not resolve names yet. */
export const PULL_SYNC_NUDGE_DELAY_MS = 3_000;

/** After a failed sync the next nudged one starts no earlier than this after it began. */
export const PULL_SYNC_RETRY_GAP_MS = 15_000;

/** What one pass says about itself; a pass that says nothing counts as good. */
export interface PullSyncPass {
  /** A source failed, so the next nudge is worth a new try before the interval is over. */
  failed: boolean;
}

export interface PullSyncTicker {
  /** Something changed that may let mail through; syncs soon if one is due or the last one failed. */
  nudge(reason: string): void;
  /** Stop ticking and resolve once a sync in flight has finished or the limit is up. Safe to call twice. */
  stop(): Promise<void>;
}

export interface PullSyncParams {
  /** One pass. It reports its own result; a rejection is logged here and the ticker goes on. */
  run: () => Promise<PullSyncPass | void>;
  /** One line per state change. */
  log: (line: string) => void;
  /** What the log lines are attributed to, e.g. `curlew-daemon`. */
  who: string;
  /** Ends the ticking; a tick already in flight still finishes. */
  signal?: AbortSignal;
  /** Short only in tests: how long until the first sync. */
  delayMs?: number;
  /** Short only in tests: how long between syncs. */
  intervalMs?: number;
  /** Short only in tests: how long a stop waits for a sync in flight. */
  stopLimitMs?: number;
  /** Short only in tests. */
  nudgeDelayMs?: number;
  /** Short only in tests. */
  retryGapMs?: number;
}

/** The parts of a sync result that name a failed source; structural, so this module stays free of the store. */
export interface PullSyncOutcome {
  folders: ReadonlyArray<{ accountId: string; folderPath: string; error: string | null }>;
  chats: ReadonlyArray<{ backend: string; accounts: ReadonlyArray<{ accountId: string; error: string | null }> }>;
  deliveries: ReadonlyArray<{
    backend: string;
    accounts: ReadonlyArray<{ accountId: string; error: string | null }>;
  }>;
}

/**
 * One line per failed source of a pull sync. The summary line only counts errors, and a count
 * that repeats every 15 minutes with nothing behind it cannot be followed up.
 */
export function pullSyncFailures(result: PullSyncOutcome): string[] {
  const lines: string[] = [];
  for (const f of result.folders) if (f.error) lines.push(`mail/${f.accountId} ${f.folderPath}: ${f.error}`);
  for (const group of [...result.chats, ...result.deliveries])
    for (const a of group.accounts) if (a.error) lines.push(`${group.backend}/${a.accountId}: ${a.error}`);
  return lines;
}

/** Start the pull sync timer. Nothing runs before `delayMs` has passed. */
export function startPullSync(params: PullSyncParams): PullSyncTicker {
  const { run, log, who, signal } = params;
  const interval = params.intervalMs ?? PULL_SYNC_INTERVAL_MS;
  const delay = params.delayMs ?? PULL_SYNC_START_DELAY_MS;
  const stopLimit = params.stopLimitMs ?? PULL_SYNC_STOP_LIMIT_MS;
  const nudgeDelay = params.nudgeDelayMs ?? PULL_SYNC_NUDGE_DELAY_MS;
  const retryGap = params.retryGapMs ?? PULL_SYNC_RETRY_GAP_MS;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let nudged: ReturnType<typeof setTimeout> | null = null;
  /** A nudge that came while a sync was running; it counts if that sync fails. */
  let missed: string | null = null;
  /** Wall clock, because that is the clock that goes on while the device sleeps. */
  let startedAt: number | null = null;
  let lastFailed = false;
  let stopped = false;
  let givenUp = false;

  const due = (): boolean => {
    if (startedAt === null) return false;
    const passed = Date.now() - startedAt;
    // Below zero the clock was set back, and nothing is known about how long it has been.
    return lastFailed || passed >= interval || passed < 0;
  };
  const start = (): void => {
    startedAt = Date.now();
    missed = null;
    const next = run()
      .then(
        (pass) => {
          lastFailed = pass?.failed === true;
        },
        (err: unknown) => {
          lastFailed = true;
          log(`${who}: the pull sync failed: ${errText(err)}`);
        },
      )
      .finally(() => {
        if (inFlight === next) inFlight = null;
        if (missed !== null) nudge(missed);
      });
    inFlight = next;
  };
  const tick = (): void => {
    timer = null;
    if (stopped || signal?.aborted) return;
    if (inFlight !== null) {
      const minutes = Math.round((Date.now() - (startedAt ?? Date.now())) / 60_000);
      log(`${who}: the previous pull sync is still running — skipping this tick (${minutes} min)`);
    } else {
      start();
    }
    timer = setTimeout(tick, interval);
  };
  const nudge = (reason: string): void => {
    if (stopped || signal?.aborted || nudged !== null) return;
    if (inFlight !== null) {
      missed = reason;
      return;
    }
    if (!due()) return;
    const sinceStart = Date.now() - (startedAt ?? 0);
    const wait = lastFailed && sinceStart >= 0 ? Math.max(nudgeDelay, retryGap - sinceStart) : nudgeDelay;
    nudged = setTimeout(() => {
      nudged = null;
      if (stopped || signal?.aborted || inFlight !== null || !due()) return;
      log(`${who}: ${reason} — syncing now`);
      if (timer !== null) clearTimeout(timer);
      start();
      timer = setTimeout(tick, interval);
    }, wait);
  };
  if (!signal?.aborted) timer = setTimeout(tick, delay);
  return {
    nudge,
    stop: async () => {
      stopped = true;
      if (nudged !== null) {
        clearTimeout(nudged);
        nudged = null;
      }
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (inFlight === null || givenUp) return;
      let limit: ReturnType<typeof setTimeout> | null = null;
      const late = new Promise<'late'>((resolve) => {
        limit = setTimeout(() => resolve('late'), stopLimit);
      });
      const outcome = await Promise.race([inFlight, late]);
      if (limit !== null) clearTimeout(limit);
      if (outcome !== 'late') return;
      givenUp = true;
      log(`${who}: the pull sync did not end within ${Math.round(stopLimit / 1000)} s — stopping without it`);
    },
  };
}
