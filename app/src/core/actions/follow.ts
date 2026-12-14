/**
 * Follow mode for a granted XMPP account (ADR 0004 §5) and for a Matrix account (ADR 0007 §5),
 * run by `curlew daemon`.
 *
 * The connection is held open with carbons on and an away, negative-priority presence, so the server
 * routes the person's chat to it. A stanza is only a WAKE-UP, though: the archive (MAM) is the
 * truth, and every wake-up runs the same `syncChats` that `curlew sync` runs, over the link that
 * is already open. So a reply is written through one path whether it arrived live, was missed
 * while the link was down, or came in while a sync was running. Wake-ups are coalesced and
 * rate-limited: a burst is one catch-up, never one per stanza.
 *
 * Matrix is the same shape with a different wake-up: the SDK's `/sync` long poll is the link, a new
 * timeline event is the hint, and the history walk `curlew sync` uses is the truth.
 *
 * Per account: take the receive lease (ADR 0002 §4) before connecting, refresh it while running,
 * reconnect with backoff, release it on stop. Log lines carry names and counts, never text.
 */

import { abortableSleep, errText } from '@curlew/protocol';
import type { ChatBackend, ChatSession, MessageSender } from '@curlew/protocol';
import {
  type DeliveryProgress,
  type IndexDatabase,
  LEASE_HEARTBEAT_MS,
  RECONNECT_CAP_MS,
  RECONNECT_FIRST_MS,
  RECONNECT_HEALTHY_MS,
  refreshReceiveLease,
  releaseReceiveLease,
  syncChats,
  takeReceiveLease,
} from '@curlew/store';
import type { SendPermit } from '@curlew/xmpp';
import { appendWriteLog } from '../write-log.ts';
import { loadConfig } from '../config.ts';
import { chatFlagsAllowed } from './mute.ts';
import { SEND_CAPABILITY } from './send.ts';

/** The least time between two catch-ups of one account. */
const FOLLOW_MIN_GAP_MS = 1_000;

/**
 * What follow mode needs from an open connection: a chat session over it, a hint when something
 * arrived, and the moment it ended. An XMPP `GrantedXmppSession` and a Matrix live connection both
 * fit; `goAvailable` is XMPP's (presence), a Matrix client has no such step.
 */
export interface FollowLink {
  chatSession(): ChatSession;
  onArrival(listener: () => void): () => void;
  /** `loggedOut`: the network dropped this device — retrying cannot help. */
  onClosed(listener: (reason: string, loggedOut?: boolean) => void): void;
  goAvailable?(): Promise<void>;
  /**
   * A sender on THIS connection, for a backend whose send needs the state this link holds: the
   * Matrix crypto store, which only the process that opened it can encrypt with (ADR 0019 §1).
   * Handed to `onSendable` so the daemon can answer a send off the session bus with it.
   */
  openSender?(permit: SendPermit): Promise<MessageSender>;
  close(): Promise<void>;
}

/** An error that says the account was logged out (`loggedOut` property, as `MatrixLoggedOutError`). */
function isLoggedOut(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { loggedOut?: unknown }).loggedOut === true;
}

export interface FollowDeps {
  db: IndexDatabase;
  /** The chat backend whose accounts are followed; its own `connect` is never used here. */
  backend: ChatBackend;
  /** Opens the session of one account. */
  open: (accountId: string, permit: SendPermit) => Promise<FollowLink>;
  /** The XMPP grant. A Matrix account has none: it names itself with `accountId`. */
  permit: SendPermit;
  /** The backend the log and the account list name; XMPP unless said otherwise. */
  backendName?: string;
  accountId?: string;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Called after anything was written, so the conversations get rebuilt. */
  onWrite: () => void;
  holder: string;
  /** The same state changes the log lines name, for the daemon's account list (ADR 0007 §3). */
  onProgress?: (event: DeliveryProgress) => void;
  /** Called when a chat session is opened or closed, so the daemon can route fetches to it. */
  onSession?: (account: { backend: string; accountId: string }, session: ChatSession | null) => void;
  /**
   * Called with the open link itself, and with null the moment it is gone, so the daemon can
   * route a send over the bus to it. Separate from `onSession`, which hands out a read session:
   * a send needs the connection, not a history walk over it.
   */
  onSendable?: (account: { backend: string; accountId: string }, link: FollowLink | null) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  leaseIntervalMs?: number;
  minGapMs?: number;
  writeLogPath?: string;
}

export interface FollowResult {
  accountId: string;
  catchUps: number;
  added: number;
  heldBy: string | null;
  /** The network refused the account for good: it was stopped and not retried. */
  loggedOut: boolean;
}

class LoggedOut extends Error {
  readonly loggedOut = true;
}

/** Follow one account until `deps.signal` aborts. Never throws: the outcome is the result. */
export async function followAccount(deps: FollowDeps): Promise<FollowResult> {
  const { db, backend, signal, log, permit } = deps;
  const accountId = deps.accountId ?? permit.account;
  const backendName = deps.backendName ?? 'xmpp';
  const who = `${backendName}/${accountId}`;
  const now = deps.now ?? (() => new Date());
  const interval = deps.leaseIntervalMs ?? LEASE_HEARTBEAT_MS;
  const sleep = deps.sleep ?? ((ms: number) => abortableSleep(ms, signal));
  const minGap = deps.minGapMs ?? FOLLOW_MIN_GAP_MS;
  const progress = (event: { type: DeliveryProgress['type'] } & Record<string, unknown>): void =>
    deps.onProgress?.({ backend: backendName, accountId, ...event } as DeliveryProgress);
  const result: FollowResult = { accountId, catchUps: 0, added: 0, heldBy: null, loggedOut: false };

  // The lease first: a `sync` on the same account stands down while a daemon holds it.
  const acquire = async (): Promise<boolean> => {
    let waitingFor: string | null = null;
    for (;;) {
      if (signal.aborted) return false;
      let acquired = false;
      let holder: string | null = null;
      try {
        const take = takeReceiveLease(db, backendName, accountId, deps.holder, now(), interval);
        acquired = take.acquired;
        holder = take.acquired ? null : take.holder;
      } catch {
        // The index was busy: not knowing who holds the account is the same as not holding it.
      }
      if (acquired) return true;
      if (holder !== waitingFor) {
        waitingFor = holder;
        log(`curlew-daemon: ${who} is held by ${holder ?? 'another process'} — waiting for the lease`);
        progress({ type: 'lease-waiting', holder });
      }
      await sleep(interval);
    }
  };

  // Holds one lease: ends when the signal aborts or the lease is lost. Returns whether it was lost.
  const followHeld = async (): Promise<boolean> => {
    let leaseLost = false;
    let busyTicks = 0;
    const stopAccount = new AbortController();
    // A `false` says somebody else holds the account NOW. A throw says the index was busy, which
    // is not the same: one busy tick is retried, two in a row stop the account before the lease
    // can look stale (same tolerance as `receiveDeliveries`).
    const heartbeat = setInterval(() => {
      let refreshed: boolean;
      try {
        refreshed = refreshReceiveLease(db, backendName, accountId, deps.holder, now(), interval);
      } catch {
        busyTicks += 1;
        if (busyTicks < 2) return;
        leaseLost = true;
        clearInterval(heartbeat);
        log(`curlew-daemon: ${who} could not refresh the receive lease (index busy) — taking it again`);
        progress({ type: 'lease-unrefreshable' });
        stopAccount.abort();
        return;
      }
      busyTicks = 0;
      if (refreshed) return;
      leaseLost = true;
      clearInterval(heartbeat);
      log(`curlew-daemon: ${who} lost the receive lease — waiting to take it again`);
      progress({ type: 'lease-lost' });
      stopAccount.abort();
    }, interval);
    const stop = (): void => stopAccount.abort();
    signal.addEventListener('abort', stop, { once: true });
    const live = stopAccount.signal;

    // The catch-up runs over the open link, not a new connection.
    let wait = RECONNECT_FIRST_MS;
    let attempt = 0;
    // The catch-up an arrival started: awaited before the session's lease use ends, so it never
    // overlaps the next round's catch-up on the same account.
    let pending: Promise<void> = Promise.resolve();
    try {
      while (!live.aborted) {
        let session: FollowLink | null = null;
        const openedAt = now().getTime();
        try {
          session = await deps.open(accountId, permit);
          const link = session;
          const overLink: ChatBackend = {
            manifest: backend.manifest,
            kind: 'chat',
            listAccounts: () => backend.listAccounts(),
            connect: async () => link.chatSession(),
          };

          let running = false;
          let again = false;
          let lastEnd = 0;
          const catchUp = async (): Promise<void> => {
            if (running) {
              again = true;
              return;
            }
            running = true;
            try {
              do {
                again = false;
                const gap = lastEnd + minGap - Date.now();
                if (gap > 0) await sleep(gap);
                if (live.aborted) return;
                const done = await syncChats(db, overLink, {
                  accountId,
                  applyChatFlags: chatFlagsAllowed(loadConfig()),
                });
                lastEnd = Date.now();
                result.catchUps += 1;
                result.added += done.added;
                log(`curlew-daemon: ${who} catch-up wrote ${done.added} added, ${done.removed} removed`);
                if (done.added > 0 || done.removed > 0) deps.onWrite();
                const failure = done.accounts.find((a) => a.error !== null)?.error;
                if (failure) log(`curlew-daemon: ${who} catch-up failed: ${failure}`);
              } while (again && !live.aborted);
            } finally {
              running = false;
            }
          };

          // The abort listener is taken off again when the link closes first: one is added per
          // reconnect, and a long-lived account would otherwise pile them up on `live`.
          let dropAbortListener = (): void => {};
          const closed = new Promise<{ reason: string; loggedOut: boolean }>((resolve) => {
            const onAbort = (): void => resolve({ reason: 'stopped', loggedOut: false });
            dropAbortListener = () => live.removeEventListener('abort', onAbort);
            session?.onClosed((reason, loggedOut) => {
              dropAbortListener();
              resolve({ reason, loggedOut: loggedOut === true });
            });
            live.addEventListener('abort', onAbort, { once: true });
          });
          const unsubscribe = session.onArrival(() => {
            log(`curlew-daemon: ${who} arrival hint — catching up`);
            const started = catchUp().catch((err: unknown) =>
              log(`curlew-daemon: ${who} catch-up failed: ${errText(err)}`),
            );
            pending = Promise.all([pending, started]).then(() => {});
          });

          if (session.goAvailable) {
            await session.goAvailable();
            appendWriteLog(
              {
                capability: SEND_CAPABILITY,
                target: accountId,
                frontend: 'daemon',
                note: 'presence available',
              },
              { path: deps.writeLogPath },
            );
          }
          log(`curlew-daemon: ${who} connected`);
          progress({ type: 'connected' });
          deps.onSession?.({ backend: backendName, accountId }, link.chatSession());
          deps.onSendable?.({ backend: backendName, accountId }, link);
          attempt = 0;
          await catchUp();
          const end = await closed;
          dropAbortListener();
          unsubscribe();
          if (live.aborted) break;
          if (end.loggedOut) throw new LoggedOut(end.reason);
          throw new Error(end.reason);
        } catch (err) {
          if (live.aborted) break;
          if (isLoggedOut(err)) {
            result.loggedOut = true;
            log(`curlew-daemon: ${who} logged out — link the device again`);
            progress({ type: 'logged-out', error: null });
            break;
          }
          attempt += 1;
          if (now().getTime() - openedAt >= RECONNECT_HEALTHY_MS) wait = RECONNECT_FIRST_MS;
          log(`curlew-daemon: ${who} reconnect in ${wait} ms (attempt ${attempt}, ${errText(err)})`);
          progress({ type: 'reconnect', delayMs: wait, attempt, reason: null });
          await abortableSleepOr(sleep, wait, live);
          wait = Math.min(wait * 2, RECONNECT_CAP_MS);
        } finally {
          deps.onSession?.({ backend: backendName, accountId }, null);
          // Before the link is closed: a send that arrives now must be told `not-followed` and
          // kept by the caller, not handed to a connection that is going down.
          deps.onSendable?.({ backend: backendName, accountId }, null);
          if (session) await session.close().catch(() => {});
          await pending;
        }
      }
    } finally {
      await pending;
      clearInterval(heartbeat);
      signal.removeEventListener('abort', stop);
      try {
        releaseReceiveLease(db, backendName, accountId, deps.holder);
      } catch {
        // A busy index leaves the lease to expire on its own.
      }
      if (!leaseLost) progress({ type: 'stopped', reason: result.loggedOut ? 'logged-out' : 'aborted' });
      log(
        `curlew-daemon: ${who} stopped (${signal.aborted ? 'aborted' : leaseLost ? 'lease lost' : result.loggedOut ? 'logged out' : 'ended'})`,
      );
    }
    return leaseLost;
  };

  // A lost lease (an index that was busy too long, a holder that took over) is not the end of the
  // account: stopping it would leave a daemon that runs but receives nothing, and exits 0.
  // An account never drops out silently: whatever throws in a round is logged and the account
  // goes back to waiting for its lease, until the signal ends it.
  while (!signal.aborted) {
    try {
      if (!(await acquire())) break;
      if (!(await followHeld())) break;
    } catch (err) {
      try {
        log(`curlew-daemon: ${who} failed (${errText(err)}) — retrying`);
      } catch {
        // A log sink that throws must not end the account either.
      }
      await sleep(interval).catch(() => {});
    }
  }
  return result;
}

/** A sleep that also ends when the account is stopped. */
async function abortableSleepOr(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  live: AbortSignal,
): Promise<void> {
  await Promise.race([sleep(ms), abortableSleep(ms + 1, live)]);
}
