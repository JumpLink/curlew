/**
 * `curlew daemon` — the receiving daemon (ADR 0002).
 *
 * A delivery-only backend (Signal, WhatsApp) has no server archive: the network forgets a message
 * once this device acknowledged it, so what this process writes is the only copy there will ever
 * be. That makes "sync every so often" a data-loss window, and WhatsApp unlinks a linked device
 * that stays away for about two weeks. A `sync` from a timer narrows the window; this closes it.
 *
 * What it does, and nothing else:
 *
 *   - receives from every ENABLED delivery-only backend, every account, `mode: 'follow'`, all at
 *     once (a follow session ends only when it is closed, so a queue would starve every account
 *     behind the first). Mail and chat backends stay on `curlew sync`: they are pull models
 *     with a cursor, and a daemon buys them nothing;
 *   - also follows every ENABLED XMPP account (`follow.ts`, ADR 0008): carbons live, the archive
 *     as the truth, so a reply reaches the index within seconds. An enabled account is the
 *     person's own — no grant is needed to follow it; grants restrict agents. It decrypts OMEMO for
 *     every one of them (ADR 0009 §9): bodies are gated per contact when an agent reads them;
 *   - follows every ENABLED Matrix account (ADR 0007 §5): the SDK's `/sync` long poll
 *     (`set_presence=offline`, through the read-only gate) keeps the client current, a new event
 *     is only a wake-up, and the same history walk `curlew sync` runs writes it. No new switch:
 *     enabling the backend is the opt-in. A device the homeserver logs out is stopped, not retried;
 *   - follows every ENABLED Telegram account the same way: mtcute's update stream is only a
 *     wake-up (`TelegramLive`), the read-only chat sync writes, and the handle never sends;
 *   - takes the receive lease per account, so a `sync` on the same account stands down — two
 *     devices on one account each acknowledge half the copy (`@curlew/store`);
 *   - reconnects a dropped session with backoff, and stops an account the network logged out;
 *   - rebuilds the conversations debounced, and once on stop, with the same address-book step
 *     `indexSync` uses;
 *   - SENDS for the accounts it is holding, when asked over the session bus (ADR 0004, amendment
 *     2026-10-30). A Signal or WhatsApp send cannot run in a second process while this one is
 *     receiving, so `curlew send` hands it here and it goes out on the connection that is already
 *     up. The daemon checks no grant (ADR 0008: grants gate the agent frontends, and this is the
 *     person's send service) and writes neither the log line nor the index row — the caller owns
 *     both, so each happens exactly once whichever process reached the network;
 *   - logs one line per state change to stderr, where journald collects it. Never message text,
 *     chat titles, peer names or phone numbers — a log line is a file that gets copied around,
 *     and the index's privacy rule applies to it.
 *
 * The stop is the other half: `params.signal` aborts, every account's session is closed, every
 * loop is awaited (so the last batch is written and nothing unacknowledged is lost), the
 * conversations are rebuilt once, the database is closed, and the caller exits 0. A daemon that
 * was asked to stop did its job.
 */

import { createHash } from 'node:crypto';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  type ByteSink,
  type ChatBackend,
  type ChatSession,
  type DeliverySession,
  type MessageBackend,
  type MessageRef,
  type AvatarSource,
  type MessageSender,
  type SendPermit,
  isAttachmentFetcherBackend,
  isChatBackend,
  isDeliveryBackend,
  isMailBackend,
  _,
  errText,
  fmt,
} from '@curlew/protocol';
import type { DeliveryProgress, DeliverySyncResult, IndexDatabase, RebuildResult } from '@curlew/store';
import {
  currentRef,
  ensurePrivateDir,
  FileSink,
  fallbackAttachmentName,
  loadAttachmentHandle,
  loadAttachments,
  newestSeq,
  readChanges,
  avatarsDir,
  previewsDir,
  receiveDeliveries,
  releaseAllReceiveLeases,
  resolveDownloadPath,
} from '@curlew/store';
import { MatrixBackend } from '@curlew/matrix';
import { TelegramBackend } from '@curlew/telegram';
import { XmppBackend } from '@curlew/xmpp';
import { builtinRegistry } from '../backends/builtin.ts';
import { backendContext } from '../backends/context.ts';
import { hiddenAccountIds, isAccountPaused } from '../visibility.ts';
import { effectiveAgentAccess, loadConfig, saveConfig, type CurlewConfig } from '../config.ts';
import { AccessBroker, type PromptUi } from '../access-broker.ts';
import { ACCESS_PROMPT_TIMEOUT_MS, withAllowRule } from '../access.ts';
import { createAccessWindowPrompt } from '../access-window-prompt.ts';
import { gioNotificationPrompt } from '../lib/access-notifications.ts';
import { gioNoticeSink, type NoticeSink } from '../lib/message-notifications.ts';
import { newNoticeState, planNotices } from '../lib/message-notices.ts';
import { contactNameFromIndex } from '../lib/contact-name.ts';
import type { Capability } from '../grants.ts';
import { configPath } from '@curlew/store';
import { AccountTable } from '../lib/daemon-accounts.ts';
import { DAEMON_WIRE_VERSION, type DaemonAvatarFile, type DaemonSendReply } from '../lib/daemon-bus.ts';
import { avatarAccountDir, avatarFiles, avatarState } from '../lib/avatar-cache.ts';
import {
  publishDaemonSend,
  type DaemonAvatarsHandler,
  type DaemonFetchHandler,
  type DaemonSendHandler,
  type DaemonSendService,
  type DaemonSetChatFlagsHandler,
  type DaemonSyncReadHandler,
} from '../lib/daemon-send-service.ts';
import {
  PULL_SYNC_INTERVAL_MS,
  PULL_SYNC_START_DELAY_MS,
  type PullSyncPass,
  type PullSyncTicker,
  pullSyncFailures,
  startPullSync,
} from '../lib/pull-sync.ts';
import { gioSyncNudges, type SyncNudgeSource } from '../lib/sync-nudges.ts';
import { followAccount, type FollowLink, type FollowResult } from './follow.ts';
import { rebuildInChild, RebuildStoppedError } from './rebuild-child.ts';
import {
  indexSync,
  openIndex,
  createRebuilds,
  rebuildWithAddressBook,
  type IndexSyncResult,
  type SyncParams,
} from './index-sync.ts';
import { deleteThrough } from './delete.ts';
import { editThrough } from './edit.ts';
import { reactThrough } from './react.ts';
import { drainOutbox, systemOutboxDeps } from './outbox.ts';
import { sendMessage, sendThrough } from './send.ts';
import { chatFlagsThrough } from './chat-flags.ts';
import { chatFlagsAllowed } from './mute.ts';
import { readSyncThrough } from './read-sync.ts';
import { storeThumbnail } from './chat-thumbnail.ts';

/** How often a running daemon looks whether another process moved the journal (ADR 0007 §2). */
const CHANGE_POLL_MS = 2_000;

/** How long the conversations wait for the last written batch before they are rebuilt. */
export const REBUILD_DEBOUNCE_MS = 30_000;
/** How often the daemon looks for sends nobody is waiting on. */
export const OUTBOX_DRAIN_MS = 30_000;

/**
 * How long an attachment fetch may go without a byte before the daemon gives up. A dead download
 * connection otherwise leaves the window's tile on its spinner for as long as the protocol library
 * takes to notice (mtcute: about 22 minutes).
 */
const FETCH_STALL_MS = 45_000;

export interface DaemonParams {
  /** The index to write; the default is the user's. `:memory:` is a test's. */
  dbPath?: string;
  configPath?: string;
  /** Restrict to one account; omit for all. */
  accountId?: string;
  /** SIGTERM/SIGINT land here. The run ends normally — see the module comment. */
  signal?: AbortSignal;
  /** Short only in tests. */
  rebuildDebounceMs?: number;
  /** How often the outbox is looked at for sends whose sender is gone. */
  outboxDrainMs?: number;
  /** One line per state change; defaults to stderr. */
  log?: (line: string) => void;
  /**
   * The delivery backends to receive. Injected by tests; by default the ones the config enables,
   * chosen by the driver the backend implements — never by its name.
   */
  backends?: readonly MessageBackend[];
  /**
   * The XMPP backend whose accounts are followed. Injected by tests; by default the registry's,
   * when the config enables it, and `null` to follow none.
   */
  xmpp?: XmppBackend | null;
  /**
   * The Matrix backend whose accounts are followed. Injected by tests; by default the registry's,
   * when the config enables it, and `null` to follow none.
   */
  matrix?: MatrixBackend | null;
  /**
   * The Telegram backend whose accounts are followed. Injected by tests; by default the registry's,
   * when the config enables it, and `null` to follow none.
   */
  telegram?: TelegramBackend | null;
  /** Short only in tests. */
  changePollMs?: number;
  /** Where the write log goes; injected by tests. */
  writeLogPath?: string;
  /** Injected by tests; null when linking the new chat messages was enough (`Rebuilds.afterChats`). */
  rebuild?: (db: IndexDatabase) => Promise<(RebuildResult & { contacts: number | null }) | null>;
  /**
   * The pull sync the daemon runs on its own timer — `indexSync`, i.e. exactly what
   * `curlew sync` runs. Injected by tests, which have no mail account and no second index.
   *
   * `null` runs none, for the one host that already has a ticker of its own: a window on a
   * platform without a background service runs this very action in-process and owns the sync
   * there (`hostReceiveLoop`), and two tickers in ONE process are not kept apart by the
   * index-writer lease — they would hold it under the same holder and both run.
   */
  pullSync?: ((params: SyncParams) => Promise<IndexSyncResult>) | null;
  /** Short only in tests: how long until the first pull sync. */
  pullSyncDelayMs?: number;
  /** Short only in tests: how long between pull syncs. */
  pullSyncIntervalMs?: number;
  /** What asks for a pull sync before its interval is over; tests pass their own. */
  syncNudges?: SyncNudgeSource;
  /**
   * How the send interface is published; injected by tests, which have no session bus. `null`
   * publishes nothing, which is also what the default does when there is no bus to publish on —
   * the daemon then receives as it always did and a send refuses on the lease this run holds.
   */
  publishSend?: typeof publishDaemonSend | null;
  /** How an agent access prompt is shown; injected by tests, which have no notification server. */
  accessPrompt?: PromptUi;
  /**
   * Where a notification for a new chat message goes; `null` shows none. Absent means the desktop
   * for the user's own index and nothing for any other, so a test's synthetic messages never
   * reach a real notification server.
   */
  noticeSink?: NoticeSink | null;
  /** Short only in tests: how long a prompt waits for an answer. */
  accessTimeoutMs?: number;
}

export interface DaemonAccountResult {
  backend: string;
  accountId: string;
  batches: number;
  added: number;
  removed: number;
  /** Set when this run stopped receiving: a logged-out device, an error, or a lost lease. */
  error: string | null;
  /** Set when ANOTHER holder has the account (a second daemon): this run left it alone. */
  heldBy: string | null;
  /** Set when no lease could be taken because the index was busy — no holder is known. */
  indexBusy: boolean;
  loggedOut: boolean;
}

export interface DaemonResult {
  backends: string[];
  accounts: DaemonAccountResult[];
  added: number;
  removed: number;
  errors: number;
  conversations: (RebuildResult & { contacts: number | null }) | null;
  /** The XMPP accounts that were followed (ADR 0004 §5, ADR 0008). */
  followed: FollowResult[];
}

/** The registry's backend `name` when the config enables it and it is a `T` (the daemon follows it), else `null`. */
function createEnabled<T>(
  config: CurlewConfig,
  name: string,
  kind: abstract new (...args: never[]) => T,
): T | null {
  const registry = builtinRegistry();
  if (!registry.enabled(config).some((plugin) => plugin.manifest.name === name)) return null;
  const created = registry.create(config, name, backendContext(name, config));
  return created instanceof kind ? created : null;
}

/** The ids of `backend`'s accounts, narrowed to `accountId` when one is given. */
async function followedAccountIds(
  backend: { listAccounts(): Promise<{ id: string }[]> } | null,
  accountId: string | undefined,
): Promise<string[]> {
  if (backend === null) return [];
  return (await backend.listAccounts()).map((a) => a.id).filter((id) => !accountId || id === accountId);
}

/** The enabled delivery-only backends — what a daemon receives and what a `sync` stands down for. */
function deliveryBackends(config: ReturnType<typeof loadConfig>): MessageBackend[] {
  const registry = builtinRegistry();
  return registry
    .enabled(config)
    .map((plugin) =>
      registry.create(config, plugin.manifest.name, backendContext(plugin.manifest.name, config)),
    )
    .filter((backend) => isDeliveryBackend(backend));
}

/**
 * The process exit code of a finished run.
 *
 * `2` when the run ended with nothing left to receive AND at least one account ended `loggedOut`:
 * the network dropped this device (WhatsApp's ~14-day unlink), a restart cannot relink it, and
 * `Restart=on-failure` would only hammer the network — so systemd is told NOT to restart
 * (`RestartPreventExitStatus=2`) and the unit shows as **failed**, which is the only signal that
 * says "nothing is being received and you have to link the device again".
 *
 * Everything else is `0`, including a normal SIGTERM stop, a run that is still receiving on
 * another account, and a machine with no linked account at all: a daemon that was asked to stop
 * did its job, and a non-zero code on a clean stop would restart-loop.
 */
export function daemonExitCode(run: Pick<DaemonResult, 'accounts'>): 0 | 2 {
  const dead = (account: DaemonAccountResult): boolean =>
    account.loggedOut || account.heldBy !== null || account.error !== null;
  if (run.accounts.length > 0 && run.accounts.every(dead) && run.accounts.some((a) => a.loggedOut)) {
    return 2;
  }
  return 0;
}

/** One log line. Names, counts and timings only — never anything a peer wrote. */
function line(event: DeliveryProgress, log: (line: string) => void): void {
  const who = `${event.backend}/${event.accountId}`;
  switch (event.type) {
    case 'connected':
      return log(`curlew-daemon: ${who} connected`);
    case 'batch':
      return log(
        `curlew-daemon: ${who} batch ${event.batches} written ` +
          `(added ${event.added}, edited ${event.edited}, removed ${event.removed})`,
      );
    case 'reconnect':
      return log(
        `curlew-daemon: ${who} reconnect in ${event.delayMs} ms (attempt ${event.attempt}` +
          `${event.reason ? `, ${event.reason}` : ''})`,
      );
    case 'logged-out':
      return log(
        `curlew-daemon: ${who} logged out — link the device again${event.error ? ` (${event.error})` : ''}`,
      );
    case 'lease-held':
      return log(`curlew-daemon: ${who} is held by ${event.holder} — not receiving it here`);
    case 'lease-busy':
      return log(
        `curlew-daemon: ${who} could not take its receive lease (the index is busy) — not receiving it here`,
      );
    case 'lease-waiting':
      return log(
        `curlew-daemon: ${who} is held by ${event.holder ?? 'another process'} — waiting for the lease`,
      );
    case 'lease-lost':
      return log(`curlew-daemon: ${who} lost the receive lease — waiting to take it again`);
    case 'lease-unrefreshable':
      return log(
        `curlew-daemon: ${who} could not refresh its receive lease (the index is busy) — stopping that account and taking it back`,
      );
    case 'stopped':
      return log(`curlew-daemon: ${who} stopped (${event.reason})`);
  }
}

/** How a session is found again: the pair a send names, and the pair `onSession` hands over. */
export function sessionKey(backend: string, accountId: string): string {
  return `${backend}/${accountId}`;
}

/**
 * What a send off the bus needs of an open connection, whoever holds it: a delivery session
 * (WhatsApp, Signal) and a chat backend's live link (Matrix, ADR 0019 §1) both offer it, and
 * nothing else of either is used here. Keeping the type this small is what lets the two kinds
 * share one map.
 */
export type SendableLive = Pick<DeliverySession, 'openSender' | 'openAvatars'>;

export interface DaemonSendHandlerOptions {
  /** The live sessions of this run, keyed by `sessionKey` — the map `onSession` keeps up to date. */
  sessions: ReadonlyMap<string, SendableLive>;
  log: (line: string) => void;
  /** Is this account paused right now? A paused account refuses a send that was already queued. */
  isPaused?: (backend: string, accountId: string) => boolean;
  /**
   * Milliseconds until a dropped account tries its connection again, `null` when it is not
   * waiting to — then the account is not this run's and the caller keeps the send.
   */
  reconnectsIn?: (backend: string, accountId: string) => number | null;
  /** Wait between two looks at `sessions`; injected by tests. */
  pause?: (ms: number) => Promise<void>;
}

/** A dropped account that reconnects within this long is waited for; a later one is refused. */
const SEND_RECONNECT_WAIT_MS = 15_000;
/** The connect after the backoff takes its own time. */
const SEND_RECONNECT_GRACE_MS = 8_000;
const SEND_RECONNECT_POLL_MS = 250;

export interface DaemonFetchHandlerOptions {
  /** The index the daemon is writing, so the handle can be looked up. */
  db: IndexDatabase;
  /** The backends that can fetch attachments for the accounts this run holds, keyed by `sessionKey`. */
  fetchBackends: ReadonlyMap<
    string,
    MessageBackend & { openAttachments: NonNullable<MessageBackend['openAttachments']> }
  >;
  log: (line: string) => void;
  /** No-progress deadline of one fetch; `FETCH_STALL_MS` when unset. */
  stallTimeoutMs?: number;
}

/** The directory the daemon keeps one attachment preview in; mirrors the window's `partDir`. */
function previewDirFor(ref: MessageRef, index: number, root: string): string {
  const key = [ref.accountId, ref.folder ?? '', ref.uid ?? '', ref.remoteId ?? '', String(index)].join(
    '\u0000',
  );
  return join(root, createHash('sha256').update(key).digest('hex'));
}

/**
 * Answer one `Send` off the session bus (ADR 0004, amendment 2026-10-30, daemon send).
 *
 * Separate from the transport and from the run so it can be tested without a bus: everything that
 * decides whether a send happens is here.
 *
 * Fail closed, in this order. The account has to be one this run holds a session for and the
 * session has to be able to send on itself, or the caller is told `not-followed` and its own
 * direct path decides what happens next. No grant is checked (ADR 0008): this is the person's
 * send service, and grants restrict the agent frontends, which check them before they get here.
 * The permit lists the one address asked for; the sender checks it again. Only then is a sender
 * opened, and it sends the ONE send plan `curlew send` would have sent (`sendThrough`), on the
 * connection that is already receiving.
 *
 * It writes no log line and indexes nothing: the caller owns both.
 */
export function createDaemonSendHandler(options: DaemonSendHandlerOptions): DaemonSendHandler {
  const { log, sessions, isPaused, reconnectsIn } = options;
  const pause = options.pause ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return async (request) => {
    const who = sessionKey(request.backend, request.account);
    if (isPaused?.(request.backend, request.account)) {
      log(`curlew-daemon: a send for ${who} was refused — the account is paused`);
      return {
        v: DAEMON_WIRE_VERSION,
        kind: 'refused',
        message: _('this account is paused — switch it on in Accounts to send from it'),
      };
    }
    let session = sessions.get(who);
    // The daemon holds this account and its connection dropped a moment ago. Telling the caller
    // `not-followed` sends it to the direct path, which then finds the lease held by this very
    // daemon and refuses with a sentence about stopping a process. So the send waits for the
    // reconnect when it is close, and says what is going on when it is not.
    const comingBack = reconnectsIn?.(request.backend, request.account);
    if ((session === undefined || session.openSender === undefined) && comingBack != null) {
      if (comingBack <= SEND_RECONNECT_WAIT_MS) {
        const looks = Math.ceil((comingBack + SEND_RECONNECT_GRACE_MS) / SEND_RECONNECT_POLL_MS);
        for (let i = 0; i < looks && sessions.get(who)?.openSender === undefined; i++) {
          await pause(SEND_RECONNECT_POLL_MS);
        }
        session = sessions.get(who);
      }
      if (session === undefined || session.openSender === undefined) {
        log(`curlew-daemon: a send for ${who} was refused — the account is reconnecting`);
        return {
          v: DAEMON_WIRE_VERSION,
          kind: 'refused',
          message: fmt(
            _('{account} lost its connection and is reconnecting — nothing was sent; send again in a moment'),
            { account: request.account },
          ),
        };
      }
    }
    if (session === undefined || session.openSender === undefined) {
      log(`curlew-daemon: a send for ${who} is not this daemon's to make — the caller keeps it`);
      return { v: DAEMON_WIRE_VERSION, kind: 'not-followed' };
    }
    let permit: SendPermit;
    try {
      const capability = `${request.backend}.send` as Capability;
      if (request.capability !== capability) {
        throw new Error(
          fmt(_('{capability} is not what {backend} sends under — nothing was sent'), {
            capability: request.capability,
            backend: request.backend,
          }),
        );
      }
      permit = { account: request.account, addresses: [request.to] };
    } catch (error) {
      log(
        `curlew-daemon: a send for ${who} was refused — the request names a capability this backend does not send under`,
      );
      return { v: DAEMON_WIRE_VERSION, kind: 'refused', message: errText(error) };
    }
    let sender: MessageSender;
    try {
      sender = await session.openSender(permit);
    } catch (error) {
      // Nothing is on the wire yet, and saying so is worth a sentence of its own: the caller
      // prints it to someone who has to decide whether to send again.
      return {
        v: DAEMON_WIRE_VERSION,
        kind: 'failed',
        message: fmt(_('the running curlew daemon could not open a sender ({reason}) — nothing was sent'), {
          reason: errText(error),
        }),
      };
    }
    try {
      if (request.edit !== undefined) {
        await editThrough(sender, { to: request.to, ...request.edit }, request.backend);
        log(`curlew-daemon: edited for ${who} on its open connection`);
        return { v: DAEMON_WIRE_VERSION, kind: 'sent', markdown: false, steps: [] };
      }
      if (request.delete !== undefined) {
        await deleteThrough(sender, { to: request.to, ...request.delete }, request.backend);
        log(`curlew-daemon: deleted for ${who} on its open connection`);
        return { v: DAEMON_WIRE_VERSION, kind: 'sent', markdown: false, steps: [] };
      }
      if (request.reaction !== undefined) {
        await reactThrough(sender, { to: request.to, ...request.reaction }, request.backend);
        log(`curlew-daemon: reacted for ${who} on its open connection`);
        return { v: DAEMON_WIRE_VERSION, kind: 'sent', markdown: false, steps: [] };
      }
      const outcome = await sendThrough(
        sender,
        {
          to: request.to,
          ...(request.text === undefined ? {} : { text: request.text }),
          ...(request.imageUrl === undefined ? {} : { imageUrl: request.imageUrl }),
          ...(request.subject === undefined ? {} : { subject: request.subject }),
          ...(request.attachments === undefined || request.attachments.length === 0
            ? {}
            : { attachments: request.attachments }),
          ...(request.replyTo === undefined ? {} : { replyTo: request.replyTo }),
          ...(request.format === undefined ? {} : { format: request.format }),
          ...(request.clientId === undefined ? {} : { clientId: request.clientId }),
        },
        request.backend,
      );
      log(`curlew-daemon: sent ${outcome.steps.length} message(s) for ${who} on its open connection`);
      return {
        v: DAEMON_WIRE_VERSION,
        kind: 'sent',
        markdown: outcome.markdown,
        // Every step names the request it answers (ADR 0021 §2), so the caller can match its
        // pending bubble without counting steps. `parseDaemonSendWire` already refused a message
        // send without one.
        steps: outcome.steps.map((step) => ({ ...step, clientId: request.clientId! })),
      };
    } catch (error) {
      log(`curlew-daemon: a send for ${who} did not complete: ${errText(error)}`);
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) } satisfies DaemonSendReply;
    } finally {
      // Only what this send opened: the session's own connection stays up and receiving.
      await sender.close().catch(() => {});
    }
  };
}

/**
 * Answer one `SetChatFlags` off the session bus (ADR 0020 §5): the person's mute or favourite of
 * one chat, written to the network on the connection the daemon already holds. Same gates as a
 * read sync: a paused account is refused, a session without a sender is handed back.
 */
export function createDaemonSetChatFlagsHandler(
  options: DaemonSendHandlerOptions,
): DaemonSetChatFlagsHandler {
  const { log, sessions, isPaused } = options;
  return async (request) => {
    const who = sessionKey(request.backend, request.account);
    if (isPaused?.(request.backend, request.account)) {
      return { v: DAEMON_WIRE_VERSION, kind: 'refused', message: _('this account is paused') };
    }
    const session = sessions.get(who);
    if (session === undefined || session.openSender === undefined) {
      return { v: DAEMON_WIRE_VERSION, kind: 'not-followed' };
    }
    let sender: MessageSender;
    try {
      sender = await session.openSender({ account: request.account, addresses: [request.to] });
    } catch (error) {
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
    }
    try {
      const done = await chatFlagsThrough(sender, {
        to: request.to,
        ...(request.mute === undefined ? {} : { mute: request.mute }),
        ...(request.favourite === undefined ? {} : { favourite: request.favourite }),
      });
      if (!done) return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: 'this network has no chat flags' };
      log(`curlew-daemon: chat flags written for ${who} on its open connection`);
      return { v: DAEMON_WIRE_VERSION, kind: 'set' };
    } catch (error) {
      log(`curlew-daemon: a chat-flags write for ${who} did not complete: ${errText(error)}`);
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
    } finally {
      await sender.close().catch(() => {});
    }
  };
}

/**
 * Answer one `SyncRead` off the session bus (#441): the person's read position, pushed to their own
 * devices on the connection the daemon already holds. Same gates as a send: paused account and
 * sessions without a sender are refused or handed back; the permit names the one chat.
 */
export function createDaemonSyncReadHandler(options: DaemonSendHandlerOptions): DaemonSyncReadHandler {
  const { log, sessions, isPaused } = options;
  return async (request) => {
    const who = sessionKey(request.backend, request.account);
    if (isPaused?.(request.backend, request.account)) {
      return { v: DAEMON_WIRE_VERSION, kind: 'refused', message: _('this account is paused') };
    }
    const session = sessions.get(who);
    if (session === undefined || session.openSender === undefined) {
      return { v: DAEMON_WIRE_VERSION, kind: 'not-followed' };
    }
    let sender: MessageSender;
    try {
      sender = await session.openSender({ account: request.account, addresses: [request.to] });
    } catch (error) {
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
    }
    try {
      const done = await readSyncThrough(sender, {
        to: request.to,
        target: { ...request.target, fromSelf: false },
        sentAt: request.sentAt,
      });
      if (!done) return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: 'this network has no read sync' };
      log(`curlew-daemon: read position synced for ${who} on its open connection`);
      return { v: DAEMON_WIRE_VERSION, kind: 'synced' };
    } catch (error) {
      log(`curlew-daemon: a read sync for ${who} did not complete: ${errText(error)}`);
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
    } finally {
      await sender.close().catch(() => {});
    }
  };
}

/**
 * Run a fetch that must keep delivering bytes: every write re-arms the deadline, and when none
 * arrives within `stallMs` the fetch is aborted and rejected, so the caller can show a retry.
 */
async function withStallDeadline<T>(
  stallMs: number,
  sink: ByteSink,
  run: (guarded: ByteSink, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expire: (error: Error) => void = () => {};
  const stalled = new Promise<never>((_resolve, reject) => {
    expire = reject;
  });
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const error = new Error(_('the download stalled — try again'));
      controller.abort(error);
      expire(error);
    }, stallMs);
  };
  const guarded: ByteSink = {
    write: (chunk) => {
      arm();
      return sink.write(chunk);
    },
    close: () => sink.close(),
  };
  arm();
  try {
    return await Promise.race([run(guarded, controller.signal), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Answer one `FetchAttachment` off the session bus (ADR 0010).
 *
 * Like `createDaemonSendHandler`, this is separate from the transport so it can be tested without
 * a bus. The account has to be one this run holds a chat session for and the backend has to be
 * able to fetch attachments, or the caller is told `not-followed` and its own direct path decides.
 * The daemon writes the file to its private previews directory and returns the path: the caller
 * cannot choose the directory, only receive what the daemon wrote.
 */
export function createDaemonFetchHandler(options: DaemonFetchHandlerOptions): DaemonFetchHandler {
  const { db, fetchBackends, log, stallTimeoutMs = FETCH_STALL_MS } = options;
  return async (request) => {
    const who = sessionKey(request.backend, request.account);
    const backend = fetchBackends.get(who);
    if (backend === undefined) {
      log(`curlew-daemon: an attachment fetch for ${who} is not this daemon's to make — the caller keeps it`);
      return { v: DAEMON_WIRE_VERSION, kind: 'not-followed' };
    }
    const ref = currentRef(db, {
      backend: request.backend,
      accountId: request.account,
      remoteId: request.remoteId,
    });
    if (request.thumb === true) {
      try {
        const stored = await withStallDeadline(stallTimeoutMs, NO_SINK, async (guarded, signal) => {
          const fetcher = await backend.openAttachments(request.account);
          return storeThumbnail(db, fetcher, ref, request.index, {
            signal,
            wrap: (real) => ({
              write: (chunk) => {
                void guarded.write(chunk);
                return real.write(chunk);
              },
              close: () => real.close(),
            }),
          });
        });
        if (stored === null) {
          return {
            v: DAEMON_WIRE_VERSION,
            kind: 'failed',
            message: _('the attachment has no thumbnail to fetch'),
          };
        }
        log(`curlew-daemon: fetched thumbnail for ${who} (${stored.bytes} bytes)`);
        return {
          v: DAEMON_WIRE_VERSION,
          kind: 'fetched',
          path: stored.path,
          filename: basename(stored.path),
          bytes: stored.bytes,
          mimeType: stored.mimeType ?? 'image/jpeg',
        };
      } catch (error) {
        log(`curlew-daemon: thumbnail fetch for ${who} failed: ${errText(error)}`);
        return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
      }
    }
    const infos = loadAttachments(db, ref);
    const info = infos.find((a) => a.index === request.index);
    const handle = info === undefined ? null : loadAttachmentHandle(db, ref, request.index);
    if (info === undefined || !info.fetchable || handle === null || handle === '') {
      log(`curlew-daemon: an attachment fetch for ${who} found no handle in the index`);
      return {
        v: DAEMON_WIRE_VERSION,
        kind: 'failed',
        message: _('the attachment was not found in the index'),
      };
    }
    const dir = ensurePrivateDir(previewDirFor(ref, request.index, previewsDir()));
    // A stale cached file would make `resolveDownloadPath` pick a colliding name, so clear first.
    for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
    const path = resolveDownloadPath(dir, info.filename, fallbackAttachmentName(info));
    const sink = new FileSink(path);
    try {
      // Connecting is under the deadline too: a connection that never comes up would otherwise
      // leave the caller's picture on its spinner for good.
      const result = await withStallDeadline(stallTimeoutMs, sink, async (guarded, signal) => {
        const fetcher = await backend.openAttachments(request.account);
        return fetcher.fetchAttachment(
          { backend: request.backend, accountId: request.account },
          { kind: info.kind, handle },
          guarded,
          { maxBytes: request.maxBytes, signal },
        );
      });
      sink.close();
      log(`curlew-daemon: fetched attachment for ${who} (${result.size} bytes)`);
      return {
        v: DAEMON_WIRE_VERSION,
        kind: 'fetched',
        path,
        filename: basename(path),
        bytes: result.size,
        mimeType: result.mimeType ?? info.mimeType ?? 'application/octet-stream',
      };
    } catch (error) {
      sink.abort(errText(error));
      log(`curlew-daemon: attachment fetch for ${who} failed: ${errText(error)}`);
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
    }
  };
}

export interface DaemonAvatarsHandlerOptions {
  /** The backends of the accounts this run holds, keyed by `sessionKey`; those with `openAvatars` serve pictures. */
  backends: ReadonlyMap<string, MessageBackend>;
  /** The live delivery sessions, keyed the same way: the way to pictures on a network that allows one connection (WhatsApp). */
  sessions?: ReadonlyMap<string, SendableLive>;
  log: (line: string) => void;
  /** Where the pictures are cached; `avatarsDir()` when unset. */
  root?: string;
  /** No-progress deadline of one picture; `FETCH_STALL_MS` when unset. */
  stallTimeoutMs?: number;
}

const NO_SINK: ByteSink = { write: () => {}, close: () => {} };

/**
 * Answer one `FetchAvatars` off the session bus: the profile pictures of some chats.
 *
 * Peers with a fresh entry in the cache are answered from it. For the rest ONE connection is
 * opened and used for each, so a screenful of rows costs one connect. A peer that fails is left
 * out of the reply (the window asks again later); a peer without a picture is `null` and leaves
 * a marker, so it is not asked for again at once. Pictures carry no message content, but they
 * are still the person's contacts: the directory is private like the previews.
 */
export function createDaemonAvatarsHandler(options: DaemonAvatarsHandlerOptions): DaemonAvatarsHandler {
  const { backends, sessions, log, root = avatarsDir(), stallTimeoutMs = FETCH_STALL_MS } = options;
  return async (request) => {
    const who = sessionKey(request.backend, request.account);
    const backend = backends.get(who);
    const session = sessions?.get(who);
    // The backend's own handle first; a session's one only where the backend has none.
    const open: (() => Promise<AvatarSource>) | null =
      backend?.openAvatars !== undefined
        ? () => backend.openAvatars!(request.account)
        : session?.openAvatars !== undefined
          ? () => session.openAvatars!()
          : null;
    if (open === null) return { v: DAEMON_WIRE_VERSION, kind: 'not-followed' };
    const avatars: Record<string, DaemonAvatarFile | null> = {};
    const missing: string[] = [];
    for (const peer of request.peers) {
      const state = avatarState(root, request.backend, request.account, peer);
      if (state.kind === 'hit') avatars[peer] = { path: state.path, mimeType: 'image/jpeg' };
      else if (state.kind === 'none') avatars[peer] = null;
      // A stale answer is still given: the window shows it now and the next ask refreshes it.
      if (state.kind === 'unknown' || state.stale) missing.push(peer);
    }
    if (missing.length === 0) return { v: DAEMON_WIRE_VERSION, kind: 'fetched', avatars };
    ensurePrivateDir(avatarAccountDir(root, request.backend, request.account));
    let source: AvatarSource;
    try {
      source = await withStallDeadline(stallTimeoutMs, NO_SINK, open);
    } catch (error) {
      log(`curlew-daemon: avatar fetch for ${who} failed: ${errText(error)}`);
      // What the cache had is still better than nothing.
      if (Object.keys(avatars).length > 0) return { v: DAEMON_WIRE_VERSION, kind: 'fetched', avatars };
      return { v: DAEMON_WIRE_VERSION, kind: 'failed', message: errText(error) };
    }
    let fetched = 0;
    try {
      for (const peer of missing) {
        const files = avatarFiles(root, request.backend, request.account, peer);
        let sink: FileSink;
        try {
          sink = new FileSink(files.image);
        } catch {
          continue; // Another window is fetching this very picture.
        }
        try {
          const result = await withStallDeadline(stallTimeoutMs, sink, (guarded, signal) =>
            source.fetchAvatar(peer, guarded, { maxBytes: request.maxBytes, signal }),
          );
          if (result === null) {
            sink.abort('no picture');
            rmSync(files.image, { force: true });
            writeFileSync(files.none, '', { mode: 0o600 });
            avatars[peer] = null;
          } else {
            sink.close();
            rmSync(files.none, { force: true });
            avatars[peer] = { path: files.image, mimeType: result.mimeType ?? 'image/jpeg' };
            fetched++;
          }
        } catch (error) {
          sink.abort(errText(error));
          log(`curlew-daemon: avatar for ${who} failed: ${errText(error)}`);
        }
      }
    } finally {
      await source.close().catch(() => {});
    }
    if (fetched > 0) log(`curlew-daemon: fetched ${fetched} avatar(s) for ${who}`);
    return { v: DAEMON_WIRE_VERSION, kind: 'fetched', avatars };
  };
}

/**
 * Receive until `params.signal` aborts, then rebuild the conversations once and close the index.
 *
 * The promise resolves when EVERY account loop has ended — not when the signal arrived — so the
 * caller can close the database knowing no write is still in flight.
 */
export async function runDeliveryDaemon(params: DaemonParams = {}): Promise<DaemonResult> {
  const log = params.log ?? ((text: string) => console.error(text));
  const config = loadConfig(params.configPath ?? configPath());
  const backends = (params.backends ?? deliveryBackends(config)).filter((backend) => {
    if (isDeliveryBackend(backend)) return true;
    // A mail or chat backend here would be a mistake in the caller, not a runtime condition to
    // discover after it connected: those models belong on `curlew sync`.
    if (isMailBackend(backend) || isChatBackend(backend)) {
      log(
        `curlew-daemon: skipping ${backend.manifest.name} — a ${backend.manifest.syncModel} backend is served by \`curlew sync\``,
      );
      return false;
    }
    return true;
  });
  const xmpp = params.xmpp === undefined ? createEnabled(config, 'xmpp', XmppBackend) : params.xmpp;
  const xmppAccounts = await followedAccountIds(xmpp, params.accountId);
  const matrix = params.matrix === undefined ? createEnabled(config, 'matrix', MatrixBackend) : params.matrix;
  const matrixAccounts = await followedAccountIds(matrix, params.accountId);
  const telegram =
    params.telegram === undefined ? createEnabled(config, 'telegram', TelegramBackend) : params.telegram;
  const telegramAccounts = await followedAccountIds(telegram, params.accountId);
  /**
   * No account to follow — the normal state of a fresh install, NOT a reason to end the run
   * (ADR 0002 §8). It used to throw, and that made the background service `failed` on every
   * machine whose owner had only mail: systemd showed red, the window showed "not running", and
   * the periodic sync this process now owns never happened. The run stays up instead: it owns the
   * pull sync, it answers the session bus (access prompts, `GetAccounts`), and adding an account
   * `try-restart`s the unit from the window, which picks the account up.
   */
  const nothingToReceive =
    backends.length === 0 &&
    xmppAccounts.length === 0 &&
    matrixAccounts.length === 0 &&
    telegramAccounts.length === 0;

  const db = openIndex(params.dbPath);
  // The child opens the index at its normal path, so another one is rebuilt here.
  const rebuilds = createRebuilds(params.dbPath === undefined ? rebuildInChild : rebuildWithAddressBook);
  const rebuild = params.rebuild ?? rebuilds.afterChats;
  const debounce = params.rebuildDebounceMs ?? REBUILD_DEBOUNCE_MS;
  // Conversations are derived from what was written, so they are rebuilt when the writes stop —
  // a burst of batches is one rebuild, not one per batch (ADR 0002 §5).
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let conversations: (RebuildResult & { contacts: number | null }) | null = null;
  /**
   * The rebuild in flight, if any. Two are never allowed to overlap: they write the same derived
   * tables, and the second one to finish would be the one whose counts are reported. A rebuild
   * asked for while one is running therefore QUEUES behind it, and the run's stop waits for the
   * queue — a `db.close()` under a running `rebuildConversations` is a use-after-close.
   */
  let inFlight: Promise<void> | null = null;
  const runRebuild = async (): Promise<void> => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    dirty = false;
    const full = await rebuild(db);
    if (full === null) return;
    conversations = full;
    log(
      `curlew-daemon: conversations rebuilt (${conversations.conversations} conversations, ` +
        `${conversations.participants} participants)`,
    );
  };
  const rebuildNow = (): Promise<void> => {
    const previous = inFlight;
    const next = (previous ?? Promise.resolve()).then(runRebuild, runRebuild);
    inFlight = next;
    return next.finally(() => {
      if (inFlight === next) inFlight = null;
    });
  };
  const schedule = (): void => {
    dirty = true;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void rebuildNow().catch((err: unknown) =>
        log(`curlew-daemon: the conversations could not be rebuilt: ${errText(err)}`),
      );
    }, debounce);
  };

  const outer = params.signal ?? new AbortController().signal;
  const run = new AbortController();
  const signal = run.signal;
  const forward = (): void => run.abort();
  if (outer.aborted) run.abort();
  else outer.addEventListener('abort', forward, { once: true });

  let followed: FollowResult[] = [];
  let followedMatrix: FollowResult[] = [];
  let followedTelegram: FollowResult[] = [];
  // The sessions this run is holding, so a send asked for over the bus reaches the connection that
  // is already up. A reconnect hands over `null` and then the new session, so a send during one
  // finds nothing and is told `not-followed` rather than going out on a connection that is gone.
  // Both kinds live here: the delivery sessions `receiveDeliveries` opens, and the follow links of
  // the chat backends whose send needs the open connection (Matrix encryption, ADR 0019 §1).
  const sessions = new Map<string, SendableLive>();
  // The backends that can fetch attachments for every account this run holds, chat or delivery.
  const fetchBackends = new Map<
    string,
    MessageBackend & { openAttachments: NonNullable<MessageBackend['openAttachments']> }
  >();
  let sendService: DaemonSendService | null = null;
  // ADR 0007: the account list for `GetAccounts` is built from the progress events the log lines
  // above already name, and the journal's newest row is announced after the daemon's own commits
  // and whenever a poll finds that another process moved it.
  const table = new AccountTable();
  for (const accountId of xmppAccounts) table.seed('xmpp', accountId, new Date());
  for (const accountId of matrixAccounts) table.seed('matrix', accountId, new Date());
  for (const accountId of telegramAccounts) table.seed('telegram', accountId, new Date());
  let lastSeq: number | null = null;
  try {
    lastSeq = newestSeq(db);
  } catch {
    // A busy index is looked at again by the next poll.
  }
  const notices =
    params.noticeSink !== undefined
      ? params.noticeSink
      : params.dbPath === undefined
        ? gioNoticeSink()
        : null;
  const noticeState = newNoticeState();
  const noticeConfigPath = params.configPath ?? configPath();
  const notify = (after: number | null): void => {
    if (!notices) return;
    try {
      const noticeConfig = loadConfig(noticeConfigPath);
      const mode = noticeConfig.ui.notifications;
      const paused = hiddenAccountIds(noticeConfig);
      for (const notice of planNotices(db, readChanges(db, after ?? 0).changes, mode, noticeState, paused))
        notices.show(notice);
    } catch (err) {
      log(`curlew-daemon: a notification could not be planned: ${errText(err)}`);
    }
  };
  const announce = (): void => {
    try {
      const newest = newestSeq(db);
      if (newest === null || newest === lastSeq) return;
      const previous = lastSeq;
      lastSeq = newest;
      sendService?.emitChanged(newest);
      notify(previous);
    } catch {
      // A busy index is looked at again by the next poll.
    }
  };
  const progress = (event: DeliveryProgress): void => {
    if (table.apply(event, new Date())) sendService?.emitAccountsChanged();
  };

  /**
   * One pass of the periodic pull sync (ADR 0002 §8) — mail and the pull-model chats, through the
   * very `indexSync` that `curlew sync` runs, so a GUI-only install needs neither a terminal nor
   * a timer. The ticker around it, and why a tick is skipped rather than queued, is in
   * `../lib/pull-sync.ts`; across processes the lock is the index-writer lease, so a `curlew sync`
   * started by hand stands down for this one and this one stands down for it.
   */
  const pullSync = params.pullSync === undefined ? indexSync : params.pullSync;
  const pullInterval = params.pullSyncIntervalMs ?? PULL_SYNC_INTERVAL_MS;
  const runPullSync = async (): Promise<PullSyncPass | void> => {
    if (pullSync === null) return;
    const result = await pullSync({
      configPath: params.configPath,
      dbPath: params.dbPath,
      rebuild: rebuilds.afterSync,
    });
    if (result.heldBy !== undefined) {
      log(
        `curlew-daemon: pull sync stood down — the index is written by ${result.heldBy ?? 'another process'}`,
      );
      return;
    }
    log(
      `curlew-daemon: pull sync done (${result.added} added, ${result.updated} updated, ` +
        `${result.removed} removed, ${result.errors} error(s))`,
    );
    for (const line of pullSyncFailures(result)) log(`curlew-daemon: pull sync failed for ${line}`);
    announce();
    return { failed: result.errors > 0 };
  };
  let pullTicker: PullSyncTicker | null = null;
  let stopNudges: (() => void) | null = null;
  /** Stop the ticker and let a sync that is running finish. Safe to call twice, and before start. */
  const stopPullSync = async (): Promise<void> => {
    stopNudges?.();
    stopNudges = null;
    await pullTicker?.stop();
  };

  const changeWatch = setInterval(announce, params.changePollMs ?? CHANGE_POLL_MS);
  // Sends a closed window or a crashed process left in the outbox (SMS retry): the persisted ladder
  // goes on here, after a restart too.
  let outboxRun: Promise<unknown> | null = null;
  const drainSends = (): void => {
    if (outboxRun !== null) return;
    outboxRun = drainOutbox({
      ...systemOutboxDeps({ dbPath: params.dbPath, configPath: params.configPath }, sendMessage),
      withDb: (fn) => fn(db),
    })
      .catch((err: unknown) => log(`curlew-daemon: the send outbox could not be worked: ${errText(err)}`))
      .finally(() => {
        outboxRun = null;
      });
  };
  const outboxWatch = setInterval(drainSends, params.outboxDrainMs ?? OUTBOX_DRAIN_MS);
  drainSends();
  try {
    log(
      nothingToReceive
        ? `curlew-daemon: nothing to receive (${params.accountId ?? 'every account'}) — idle` +
            `${pullSync === null ? '' : `, syncing every ${Math.round(pullInterval / 60_000)} min`}` +
            '; stop with SIGTERM'
        : `curlew-daemon: receiving from ${backends.map((b) => b.manifest.name).join(', ') || 'no delivery backend'}` +
            `${xmppAccounts.length > 0 ? ` and following ${xmppAccounts.length} xmpp account(s)` : ''}` +
            `${matrixAccounts.length > 0 ? `${xmppAccounts.length > 0 ? ',' : ' and following'} ${matrixAccounts.length} matrix account(s)` : ''}` +
            `${telegramAccounts.length > 0 ? `${xmppAccounts.length + matrixAccounts.length > 0 ? ',' : ' and following'} ${telegramAccounts.length} telegram account(s)` : ''} ` +
            `(${params.accountId ?? 'every account'}) — stop with SIGTERM`,
    );
    // Armed inside the `try` so the `finally` below is what stops it: a throw between here and
    // the stop would otherwise leave a timer holding the event loop open with a closed index.
    if (pullSync !== null) {
      const ticker = startPullSync({
        run: runPullSync,
        log,
        who: 'curlew-daemon',
        signal,
        delayMs: params.pullSyncDelayMs ?? PULL_SYNC_START_DELAY_MS,
        intervalMs: pullInterval,
      });
      pullTicker = ticker;
      stopNudges = (params.syncNudges ?? gioSyncNudges)((reason) => ticker.nudge(reason));
    }
    // The prompt service (ADR 0009). The policy is read afresh per request, so a rule edited by
    // hand applies at once; "Always" saves through the same path as every other config write.
    const accessConfigPath = params.configPath ?? configPath();
    const accessNameOf = (ask: { account: string; contact?: string }) =>
      contactNameFromIndex(db, ask.account, ask.contact);
    // Asked in the window when one is open and focused, in a notification otherwise; the first
    // answer wins. An injected prompt (tests) replaces both.
    const accessWindow =
      params.accessPrompt === undefined
        ? createAccessWindowPrompt({
            notification: gioNotificationPrompt({ nameOf: accessNameOf }),
            windowPresent: () => sendService?.windowPresent() ?? false,
            emitPending: () => sendService?.emitAccessPending(),
            nameOf: accessNameOf,
            timeoutMs: params.accessTimeoutMs ?? ACCESS_PROMPT_TIMEOUT_MS,
          })
        : undefined;
    const accessBroker = new AccessBroker({
      ui: params.accessPrompt ?? accessWindow!,
      policy: () => effectiveAgentAccess(loadConfig(accessConfigPath)),
      addRule: (ask, scope) =>
        saveConfig(
          withAllowRule(
            loadConfig(accessConfigPath),
            scope === 'conversation' && ask.conversation !== undefined
              ? { account: ask.account, conversation: ask.conversation, kind: ask.kind }
              : ask,
          ),
          accessConfigPath,
        ),
      log,
      timeoutMs: params.accessTimeoutMs,
    });
    const publish = params.publishSend === undefined ? publishDaemonSend : params.publishSend;
    sendService =
      publish === null
        ? null
        : publish(
            createDaemonSendHandler({
              sessions,
              log,
              isPaused: (backend, accountId) =>
                isAccountPaused(loadConfig(accessConfigPath), backend, accountId),
              reconnectsIn: (backend, accountId) => table.reconnectsIn(backend, accountId, new Date()),
            }),
            {
              log,
              accounts: () => table.reply(),
              access: (request) => accessBroker.request(request),
              accessWindow,
              fetch: createDaemonFetchHandler({ db, fetchBackends, log }),
              avatars: createDaemonAvatarsHandler({ backends: fetchBackends, sessions, log }),
              setChatFlags: createDaemonSetChatFlagsHandler({
                sessions,
                log,
                isPaused: (backend, accountId) =>
                  isAccountPaused(loadConfig(accessConfigPath), backend, accountId),
              }),
              syncRead: createDaemonSyncReadHandler({
                sessions,
                log,
                isPaused: (backend, accountId) =>
                  isAccountPaused(loadConfig(accessConfigPath), backend, accountId),
              }),
              onSessionEnd: (session) => {
                accessBroker.endSession(session);
                log('curlew-daemon: an agent session ended — its temporary access grants are gone');
              },
            },
          );
    for (const backend of backends) {
      void backend
        .listAccounts()
        .then((known) => {
          let seeded = false;
          for (const account of known) {
            if (params.accountId && account.id !== params.accountId) continue;
            seeded = table.seed(backend.manifest.name, account.id, new Date()) || seeded;
          }
          if (seeded) sendService?.emitAccountsChanged();
        })
        .catch(() => {});
    }
    const onFollowSession =
      (backend: MessageBackend) =>
      (account: { backend: string; accountId: string }, session: ChatSession | null): void => {
        const key = sessionKey(account.backend, account.accountId);
        if (session === null || !isAttachmentFetcherBackend(backend)) {
          fetchBackends.delete(key);
        } else {
          fetchBackends.set(key, backend);
        }
      };
    /**
     * A follow link that can send on itself goes into `sessions`, so `Send` off the bus is
     * answered on the connection that is already up — for Matrix the only one that can encrypt.
     * A link without `openSender` is not registered at all: the caller is then told
     * `not-followed` and sends on its own path, which is what every backend did before.
     */
    const onFollowSendable = (
      account: { backend: string; accountId: string },
      link: FollowLink | null,
    ): void => {
      const key = sessionKey(account.backend, account.accountId);
      if (link === null) sessions.delete(key);
      else if (link.openSender !== undefined)
        sessions.set(key, { openSender: (permit) => link.openSender!(permit) });
    };
    const followAll = (
      backend: ChatBackend & MessageBackend,
      backendName: string,
      accounts: readonly string[],
      open: (id: string, permit: SendPermit) => Promise<FollowLink>,
    ): Promise<FollowResult[]> =>
      Promise.all(
        accounts.map((accountId) =>
          followAccount({
            db,
            backend,
            backendName,
            accountId,
            open,
            permit: { account: accountId, addresses: [] },
            signal,
            log,
            onWrite: () => {
              schedule();
              announce();
            },
            onProgress: progress,
            onSession: onFollowSession(backend),
            onSendable: onFollowSendable,
            holder: String(process.pid),
            writeLogPath: params.writeLogPath,
          }),
        ),
      );
    const following = followAll(xmpp as XmppBackend, 'xmpp', xmppAccounts, (id, permit) =>
      (xmpp as XmppBackend).openGranted(id, permit, { decrypt: true }),
    ).then((done) => {
      followed = done;
    });
    const followingMatrix = followAll(matrix as MatrixBackend, 'matrix', matrixAccounts, (id) =>
      (matrix as MatrixBackend).connectLive(id),
    ).then((done) => {
      followedMatrix = done;
    });
    const followingTelegram = followAll(telegram as TelegramBackend, 'telegram', telegramAccounts, (id) =>
      (telegram as TelegramBackend).connectLive(id),
    ).then((done) => {
      followedTelegram = done;
    });
    const [results] = await Promise.all([
      Promise.all(
        backends.map(
          async (backend): Promise<DeliverySyncResult> =>
            receiveDeliveries(db, backend as Parameters<typeof receiveDeliveries>[1], {
              mode: 'follow',
              signal,
              accountId: params.accountId,
              applyChatFlags: chatFlagsAllowed(loadConfig()),
              onProgress: (event) => {
                if (event.type === 'batch') {
                  schedule();
                  announce();
                }
                progress(event);
                line(event, log);
              },
              onSession: (account, session) => {
                const key = sessionKey(account.backend, account.accountId);
                if (session === null) {
                  sessions.delete(key);
                  fetchBackends.delete(key);
                } else {
                  sessions.set(key, session);
                  if (isAttachmentFetcherBackend(backend)) fetchBackends.set(key, backend);
                }
              },
            }),
        ),
      ),
      following,
      followingMatrix,
      followingTelegram,
    ]);
    /**
     * There was nothing to receive, so every loop above returned at once — the run still stays up
     * until the signal (ADR 0002 §8). It owns the pull sync, and it answers the session bus, so
     * the window sees a running background service and an access prompt still has somebody to
     * ask. Adding the first account `try-restart`s the unit, which then picks it up.
     */
    if (nothingToReceive && !signal.aborted) {
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
    // The pull sync is stopped before the rebuild flush below, not after: it writes to the very
    // index the rebuild derives from, and a tick landing mid-rebuild would make the counts a race.
    await stopPullSync();
    // The writes are in: no more debounced rebuilds are scheduled, and whatever is already running
    // or queued is awaited — `rebuildNow` chains behind it, so this covers a rebuild that started
    // before the last batch was written (then `dirty` is still set and one more pass is due).
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    // Stopping the service stops a rebuild process too. That is no failed run: the next start does a
    // full rebuild first.
    while (inFlight !== null) {
      await inFlight.catch((err: unknown) => {
        if (!(err instanceof RebuildStoppedError)) throw err;
      });
    }
    if (dirty) await rebuildNow();
    const accounts: DaemonAccountResult[] = [
      ...results.flatMap((r) =>
        r.accounts.map((a) => ({
          backend: a.backend,
          accountId: a.accountId,
          batches: a.batches,
          added: a.added,
          removed: a.removed,
          error: a.error,
          heldBy: a.heldBy ?? null,
          indexBusy: a.indexBusy === true,
          loggedOut: a.loggedOut === true,
        })),
      ),
      // A Matrix follow ends the way a delivery account does: `2` when the homeserver dropped
      // every account that was left, so systemd does not restart a device nobody can relink.
      ...followedMatrix.map((f) => ({
        backend: 'matrix',
        accountId: f.accountId,
        batches: f.catchUps,
        added: f.added,
        removed: 0,
        error: null,
        heldBy: f.heldBy,
        indexBusy: false,
        loggedOut: f.loggedOut,
      })),
      ...followedTelegram.map((f) => ({
        backend: 'telegram',
        accountId: f.accountId,
        batches: f.catchUps,
        added: f.added,
        removed: 0,
        error: null,
        heldBy: f.heldBy,
        indexBusy: false,
        loggedOut: f.loggedOut,
      })),
    ];
    const errors = accounts.filter((a) => a.error !== null).length;
    log(
      `curlew-daemon: stopped — ${accounts.length} account(s), ${accounts.reduce((n, a) => n + a.added, 0)} message(s) received, ${errors} error(s)`,
    );
    return {
      backends: backends.map((b) => b.manifest.name),
      accounts,
      added: results.reduce((n, r) => n + r.added, 0),
      removed: results.reduce((n, r) => n + r.removed, 0),
      errors,
      conversations,
      followed: [...followed, ...followedMatrix, ...followedTelegram],
    };
  } finally {
    // Idempotent, and the only place that is reached when the run ends by a throw: a tick left
    // running here would write through a handle `db.close()` is about to take away.
    await stopPullSync();
    clearInterval(changeWatch);
    clearInterval(outboxWatch);
    await (outboxRun as Promise<unknown> | null);
    notices?.close();
    // Give the name up before the sessions are gone: a caller that arrives after this gets
    // "no daemon" and takes its own direct path, which is true from here on.
    sendService?.close();
    sessions.clear();
    outer.removeEventListener('abort', forward);
    // A stop that raced an account loop (one still opening its link) never reached that loop's own
    // release; give back whatever this process still holds so the next daemon need not wait.
    try {
      releaseAllReceiveLeases(db, String(process.pid));
    } catch {
      // A busy index leaves them to expire — or to be reclaimed, the pid being gone.
    }
    db.close();
  }
}
