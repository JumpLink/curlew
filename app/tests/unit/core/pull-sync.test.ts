import { describe, expect, it } from '@gjsify/unit';

import {
  PULL_SYNC_INTERVAL_MS,
  PULL_SYNC_START_DELAY_MS,
  PULL_SYNC_STOP_LIMIT_MS,
  pullSyncFailures,
  startPullSync,
} from '../../../src/core/lib/pull-sync.ts';

/**
 * The pull-sync ticker on its own, with no index behind it: the two rules that keep a second
 * index writer out of one process — one tick at a time, and a stop that waits for the tick in
 * flight. The cross-process half of that is the index-writer lease and belongs to
 * `index-sync`, not here.
 */

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export default async () => {
  await describe('the pull sync ticker', async () => {
    await it('runs nothing before the start delay has passed', async () => {
      let runs = 0;
      const ticker = startPullSync({
        run: async () => {
          runs++;
        },
        log: () => {},
        who: 'test',
        delayMs: 10_000,
      });
      await wait(5);
      expect(runs).toBe(0);
      await ticker.stop();
      await wait(5);
      expect(runs).toBe(0);
    });

    await it('keeps the interval the sync timer used', () => {
      expect(PULL_SYNC_INTERVAL_MS).toBe(15 * 60_000);
      expect(PULL_SYNC_START_DELAY_MS < PULL_SYNC_INTERVAL_MS).toBe(true);
      // systemd kills the daemon after 90 s, and the last rebuild still has to fit in.
      expect(PULL_SYNC_STOP_LIMIT_MS <= 45_000).toBe(true);
    });

    await it('skips a tick instead of queueing it while a sync is still running', async () => {
      let started = 0;
      let peak = 0;
      let running = 0;
      const logs: string[] = [];
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const ticker = startPullSync({
        run: async () => {
          started++;
          running++;
          peak = Math.max(peak, running);
          await gate;
          running--;
        },
        log: (line) => logs.push(line),
        who: 'test',
        delayMs: 1,
        intervalMs: 1,
      });
      // Several intervals pass while the first sync is held: a queue would collect them all and
      // then run them back to back for good.
      await wait(20);
      expect(started).toBe(1);
      expect(peak).toBe(1);
      expect(logs.some((l) => l.includes('still running — skipping this tick'))).toBe(true);
      open();
      await ticker.stop();
      expect(peak).toBe(1);
    });

    await it('waits for the sync in flight when it is stopped', async () => {
      let finished = false;
      let open: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const ticker = startPullSync({
        run: async () => {
          await gate;
          finished = true;
        },
        log: () => {},
        who: 'test',
        delayMs: 1,
        intervalMs: 1_000,
      });
      await wait(10);
      let stopped = false;
      const stopping = ticker.stop().then(() => {
        stopped = true;
      });
      await wait(5);
      // The caller closes the index as soon as `stop()` resolves, so it must not resolve yet.
      expect(stopped).toBe(false);
      expect(finished).toBe(false);
      open();
      await stopping;
      expect(finished).toBe(true);
      // Twice is allowed: the daemon stops it before the rebuild flush and again in `finally`.
      await ticker.stop();
    });

    await it('stops without a sync that hangs, and waits for it only once', async () => {
      const logs: string[] = [];
      const ticker = startPullSync({
        run: () => new Promise<void>(() => {}),
        log: (line) => logs.push(line),
        who: 'test',
        delayMs: 1,
        intervalMs: 10_000,
        stopLimitMs: 30,
      });
      await wait(10);
      await ticker.stop();
      await ticker.stop();
      expect(logs.filter((l) => l.includes('stopping without it')).length).toBe(1);
    });

    await it('logs a failed sync and goes on ticking', async () => {
      let runs = 0;
      const logs: string[] = [];
      const ticker = startPullSync({
        run: async () => {
          runs++;
          throw new Error('the index is locked');
        },
        log: (line) => logs.push(line),
        who: 'test',
        delayMs: 1,
        intervalMs: 1,
      });
      await wait(20);
      await ticker.stop();
      expect(runs > 1).toBe(true);
      expect(logs.some((l) => l.includes('the pull sync failed: the index is locked'))).toBe(true);
    });

    /** A ticker whose first pass has run; `results` says for each pass whether it fails. */
    const nudgeable = async (
      results: boolean[],
      options: { intervalMs?: number; retryGapMs?: number } = {},
    ) => {
      const starts: number[] = [];
      const logs: string[] = [];
      const ticker = startPullSync({
        run: async () => {
          starts.push(Date.now());
          return { failed: results[starts.length - 1] ?? false };
        },
        log: (line) => logs.push(line),
        who: 'test',
        delayMs: 1,
        intervalMs: options.intervalMs ?? 60_000,
        nudgeDelayMs: 1,
        retryGapMs: options.retryGapMs ?? 1,
      });
      await wait(15);
      return { ticker, starts, logs };
    };

    await it('ignores a nudge while the last good sync is recent', async () => {
      const { ticker, starts } = await nudgeable([false]);
      ticker.nudge('woke up');
      await wait(20);
      expect(starts.length).toBe(1);
      await ticker.stop();
    });

    await it('syncs on a nudge once the interval has passed on the wall clock', async () => {
      const { ticker, starts, logs } = await nudgeable([false], { intervalMs: 60_000 });
      // The device slept for an hour: the timer did not move, the clock did.
      const realNow = Date.now;
      Date.now = () => realNow() + 3_600_000;
      try {
        ticker.nudge('woke up');
        ticker.nudge('network is back');
        await wait(20);
      } finally {
        Date.now = realNow;
      }
      expect(starts.length).toBe(2);
      expect(logs.some((l) => l.includes('woke up — syncing now'))).toBe(true);
      await ticker.stop();
    });

    await it('tries a failed sync again on a nudge, but not at once', async () => {
      const { ticker, starts } = await nudgeable([true, false], { retryGapMs: 60 });
      ticker.nudge('keyring unlocked');
      await wait(120);
      expect(starts.length).toBe(2);
      expect(starts[1] - starts[0] >= 55).toBe(true);
      // That one worked, so there is nothing left to try again.
      ticker.nudge('network is back');
      await wait(20);
      expect(starts.length).toBe(2);
      await ticker.stop();
    });

    await it('remembers a nudge that came during a sync, for the case that it fails', async () => {
      let runs = 0;
      const ticker = startPullSync({
        run: async () => {
          runs++;
          await wait(20);
          return { failed: runs === 1 };
        },
        log: () => {},
        who: 'test',
        delayMs: 1,
        intervalMs: 60_000,
        nudgeDelayMs: 1,
        retryGapMs: 1,
      });
      await wait(10);
      ticker.nudge('network is back');
      await wait(80);
      expect(runs).toBe(2);
      await ticker.stop();
    });

    await it('does nothing on a nudge after the stop, or before the first sync', async () => {
      let runs = 0;
      const ticker = startPullSync({
        run: async () => {
          runs++;
        },
        log: () => {},
        who: 'test',
        delayMs: 60_000,
        nudgeDelayMs: 1,
      });
      ticker.nudge('network is back');
      await wait(10);
      await ticker.stop();
      ticker.nudge('woke up');
      await wait(10);
      expect(runs).toBe(0);
    });

    await it('never starts when the signal is already aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      let runs = 0;
      const ticker = startPullSync({
        run: async () => {
          runs++;
        },
        log: () => {},
        who: 'test',
        signal: controller.signal,
        delayMs: 1,
        intervalMs: 1,
      });
      await wait(10);
      await ticker.stop();
      expect(runs).toBe(0);
    });
  });

  await describe('the pull sync failure lines', async () => {
    await it('names every failed folder and account, and nothing that succeeded', async () => {
      const lines = pullSyncFailures({
        folders: [
          { accountId: 'mail-a', folderPath: 'INBOX', error: null },
          { accountId: 'mail-a', folderPath: 'Spam', error: 'NO [NONEXISTENT]' },
        ],
        chats: [{ backend: 'telegram', accounts: [{ accountId: 'tg-1', error: 'FLOOD_WAIT_30' }] }],
        deliveries: [{ backend: 'whatsapp', accounts: [{ accountId: 'wa-1', error: null }] }],
      });
      expect(lines.length).toBe(2);
      expect(lines[0]).toBe('mail/mail-a Spam: NO [NONEXISTENT]');
      expect(lines[1]).toBe('telegram/tg-1: FLOOD_WAIT_30');
    });
  });
};
