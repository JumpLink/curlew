/**
 * The real client: matrix-js-sdk with its Rust crypto compiled to WebAssembly
 * (`@matrix-org/matrix-sdk-crypto-wasm`) — the web-standards path ADR 0001 §7 prefers over a
 * native addon. It runs on GJS through gjsify on fetch, WebAssembly and WebCrypto.
 *
 * Everything else in this package talks to `MatrixApi`; this file is the only one that
 * constructs matrix-js-sdk, so the tests never need a homeserver.
 *
 * Why a sync loop at all, for a client that reads history with `/messages`: room keys of
 * encrypted rooms arrive as to-device messages, and only `/sync` delivers them. `connect` runs
 * the SDK's sync until the first complete response (`PREPARED`) — room list, read receipts, and
 * every room key queued for this device since the last run, handed to the crypto — and saves the
 * crypto store before any history is read. `close` saves it again after the loop has stopped.
 *
 * This client is also the only thing that can ENCRYPT (ADR 0019): the Megolm session lives in the
 * crypto store it opened, so a send into an encrypted room is routed here and goes out through
 * `encrypt`. The transport stays shut while nothing is being sent — `liveFetch` opens the one
 * `m.room.encrypted` endpoint only for the rooms of a granted sender, only while it is open.
 */

import { _, fmt } from '@curlew/protocol';
import type { SecretStore } from '@curlew/store';
import {
  IDBCursor,
  IDBCursorWithValue,
  IDBDatabase,
  IDBFactory,
  IDBIndex,
  IDBKeyRange,
  IDBObjectStore,
  IDBOpenDBRequest,
  IDBRequest,
  IDBTransaction,
  IDBVersionChangeEvent,
} from 'fake-indexeddb';
import type { MatrixClient, MatrixEvent, Room, SyncState } from 'matrix-js-sdk';
// Not re-exported from the package root, and types only: the content shape `sendEvent` takes.
import type { RoomMessageEventContent } from 'matrix-js-sdk/lib/@types/events.js';
import type { ISavedSync } from 'matrix-js-sdk/lib/store/index.js';
import type { MatrixApi, MatrixEncrypt, MatrixLive, MxEvent, MxMessagesPage, MxRoom } from './api.ts';
import { liveFetch, MatrixSendWindows, ReadOnlyViolation, refusals } from './guard.ts';
import { IndexedDbSnapshot } from './idb-snapshot.ts';
import { roomFactsOf } from './map.ts';
import { sdkLogLevel, sdkLogLine, type SdkLogLevel } from './redact.ts';
import { SavedSync } from './saved-sync.ts';
import { setupFetch } from './setup-fetch.ts';

export type MatrixSdk = typeof import('matrix-js-sdk');

/**
 * matrix-js-sdk and the crypto's WASM glue, loaded on first use rather than at startup.
 */
export async function loadMatrixSdk(): Promise<MatrixSdk> {
  // The dynamic import is for STARTUP COST, not for loadability. It used to be both: the
  // `--app node` target resolved ESM imports with CJS-first conditions (`['require','node',
  // 'module']`) and then applied Node-mode default interop, so `bs58`'s `import basex from
  // 'base-x'` bound base-x's CJS build and a `default` that was not a function — evaluating the
  // SDK threw `(0, x.default) is not a function` at module init. gjsify#1840 lists only the
  // condition the call site actually is, and `loadMatrixSdk()` now succeeds in a `--app node`
  // bundle (pinned by a test in this repo). Keep the import lazy for the reason above: a
  // mail-only run, and every MCP call that does not touch Matrix, must not evaluate the SDK or
  // its crypto WASM.
  const sdk = await import('matrix-js-sdk');
  await quietGlobalLoggers();
  return sdk;
}

/** The SDK's logger interface, as `createClient` takes it (not exported under a name). */
type Logger = NonNullable<Parameters<MatrixSdk['createClient']>[0]['logger']>;

/** How long the server may hold one `/sync` open when nothing happens. */
export const SYNC_POLL_TIMEOUT_MS = 30_000;

/** How long the first sync may take before `connect` gives up. */
const FIRST_SYNC_TIMEOUT_MS = 120_000;

/**
 * matrix-js-sdk logs every request and every login step at info or debug to the console — on the
 * MCP server that is the protocol stream. Only `warn` and `error` pass by default (`warn`), to
 * stderr, and never an argument that is not a string or an Error: a logged object can carry an
 * event's content. Identifiers are redacted and the per-event decryption warning is only counted
 * (`redact.ts`). `CURLEW_MATRIX_LOG` raises the level for a diagnosis; nothing ever reaches stdout.
 */
const drop = (): void => {};
const toStderr =
  (level: string, limit: SdkLogLevel) =>
  (...msg: unknown[]): void => {
    const line = sdkLogLine(level, msg, limit);
    if (line) console.error(line);
  };

/** The logger handed to every client — login, sync and follow alike. */
export function quietLogger(limit: SdkLogLevel = sdkLogLevel()): Logger {
  const logger: Logger = {
    trace: toStderr('trace', limit),
    debug: toStderr('debug', limit),
    info: toStderr('info', limit),
    warn: toStderr('warning', limit),
    error: toStderr('error', limit),
    getChild: () => logger,
  };
  return logger;
}

let globalLoggersQuiet = false;

/** loglevel's method names, mapped to the level a line is labelled with; anything else is chatter. */
const METHOD_LEVELS: Readonly<Record<string, string | undefined>> = {
  trace: 'trace',
  debug: 'debug',
  info: 'info',
  warn: 'warning',
  error: 'error',
  log: 'debug',
};

/**
 * The same for the SDK's module-level loggers (room and event models log through a global
 * `loglevel` logger, not the client's, at debug level to stdout). Every logger registered so far
 * is rebuilt; children created later copy the parent's factory.
 */
async function quietGlobalLoggers(): Promise<void> {
  if (globalLoggersQuiet) return;
  globalLoggersQuiet = true;
  const loglevel = (await import('loglevel')).default;
  const limit = sdkLogLevel();
  const factory = (method: string) => {
    const level = METHOD_LEVELS[method];
    return level === undefined ? drop : toStderr(level, limit);
  };
  for (const logger of [loglevel, ...Object.values(loglevel.getLoggers())]) {
    logger.methodFactory = factory as typeof logger.methodFactory;
    logger.rebuild();
  }
}

/**
 * The IndexedDB the Rust crypto persists into. Neither GJS nor Node has one, so an in-memory
 * implementation is installed — once per process, and only where no IndexedDB exists — and its
 * contents live in the account's secret file between runs (`IndexedDbSnapshot`). The crypto
 * store looks the factory up on the global object, so it has to be a global.
 */
export function ensureIndexedDb(): IDBFactory {
  const g = globalThis as unknown as Record<string, unknown>;
  if (!g.indexedDB) {
    Object.assign(g, {
      indexedDB: new IDBFactory(),
      IDBCursor,
      IDBCursorWithValue,
      IDBDatabase,
      IDBFactory,
      IDBIndex,
      IDBKeyRange,
      IDBObjectStore,
      IDBOpenDBRequest,
      IDBRequest,
      IDBTransaction,
      IDBVersionChangeEvent,
    });
  }
  return g.indexedDB as IDBFactory;
}

/** The IndexedDB name prefix of one account's crypto store. */
export function cryptoStorePrefix(accountId: string): string {
  // Names the IndexedDB stores inside the account's snapshot; changing it orphans the crypto store.
  return `curlew-${accountId}`;
}

export interface MatrixSession {
  homeserver: string;
  userId: string;
  deviceId: string;
  accessToken: string;
  /** The account's secret file: the crypto store is saved into it. */
  store: SecretStore;
  accountId: string;
  /** The transport under the read-only gate; the process's `fetch` unless a test supplies one. */
  fetch?: typeof globalThis.fetch;
}

/** The server told this device its token is gone — retrying cannot help (`M_UNKNOWN_TOKEN`, 401). */
export function isLoggedOutError(err: unknown): boolean {
  const e = err as { errcode?: unknown; httpStatus?: unknown } | null;
  return e?.errcode === 'M_UNKNOWN_TOKEN' || e?.httpStatus === 401;
}

/** The homeserver took too long over the first `/sync`: a large account, or a busy machine. */
export class MatrixSlowSyncError extends Error {
  constructor(seconds: number) {
    super(fmt(_('the homeserver did not answer within {seconds} s'), { seconds }));
    this.name = 'MatrixSlowSyncError';
  }
}

/** No answer, or one that says "later" (429, 5xx): the login is fine and the next try may work. */
export function isTemporaryError(err: unknown): boolean {
  const e = err as { name?: unknown; httpStatus?: unknown } | null;
  if (e?.name === 'ConnectionError' || e?.name === 'MatrixSlowSyncError') return true;
  return typeof e?.httpStatus === 'number' && (e.httpStatus === 429 || e.httpStatus >= 500);
}

/**
 * The homeserver already holds one-time keys under this device id that this process's Olm account
 * did not make: the crypto store was lost or regenerated. Uploading never succeeds again, so
 * retrying cannot help — the account has to be added again (same class of error as a dead token).
 */
export class MatrixKeysOutOfSyncError extends Error {
  readonly loggedOut = true;
  constructor() {
    super(_('the device keys are out of sync with the server — add the account again in Accounts'));
    this.name = 'MatrixKeysOutOfSyncError';
  }
}

/** A `/keys/upload` answer that says a one-time key of this device exists already. */
export function isKeyUploadConflict(url: string, status: number, body: string): boolean {
  return (
    status === 400 &&
    url.includes('/keys/upload') &&
    /one time key .* already exists/i.test(body)
  );
}

const liveAccounts = new Set<string>();

/**
 * One live client per account and process: opening the crypto store deletes every IndexedDB under
 * the account's prefix in the process-wide factory (`restore`), which would wipe a running
 * client's database. Returns the release function; throws when the account is already open.
 */
export function claimAccount(accountId: string): () => void {
  if (liveAccounts.has(accountId)) {
    throw new Error(_('this Matrix account is already connected in this process'));
  }
  liveAccounts.add(accountId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    liveAccounts.delete(accountId);
  };
}

/** Whether the server turned down a `/sync` that resumes from a token; a dead login is not that. */
export function isRefusedResume(url: string, status: number): boolean {
  if (status < 400 || status >= 500 || [401, 403, 408, 429].includes(status)) return false;
  const { pathname, searchParams } = new URL(url);
  return pathname.endsWith('/sync') && searchParams.has('since');
}

/** The SDK would go on asking with the refused token; the connection ends and starts anew. */
class ResumeRefusedError extends Error {}

export type MatrixConnector = (session: MatrixSession) => Promise<MatrixApi>;

function toMxEvent(event: MatrixEvent): MxEvent {
  const raw = event.event as { redacts?: unknown };
  const failure = event.isDecryptionFailure();
  return {
    eventId: event.getId() ?? '',
    type: event.getType(),
    sender: event.getSender() ?? '',
    ts: event.getTs(),
    ...(event.isState() ? { stateKey: event.getStateKey() ?? '' } : {}),
    content: event.getContent(),
    ...(typeof raw.redacts === 'string' ? { redacts: raw.redacts } : {}),
    redacted: event.isRedacted(),
    undecryptable: failure ? String(event.decryptionFailureReason ?? 'unknown') : null,
  };
}

function receiptTs(room: Room, userId: string): number | null {
  const receipt = room.getReadReceiptForUserId(userId);
  if (!receipt) return null;
  // The read event's own timestamp when the room holds it; otherwise the time of the receipt,
  // which is never earlier than the event it points at.
  return room.findEventById(receipt.eventId)?.getTs() ?? receipt.data?.ts ?? null;
}

function directRoomIds(client: MatrixClient): Map<string, string> {
  const content = (client.getAccountData('m.direct' as never)?.getContent() ?? {}) as Record<string, unknown>;
  const rooms = new Map<string, string>();
  for (const [userId, ids] of Object.entries(content)) {
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') rooms.set(id, userId);
  }
  return rooms;
}

/** Whether the account's own `room` push rule for the room is on and notifies nobody. */
function mutedByRule(client: MatrixClient, roomId: string): boolean | null {
  const rules = (client as { pushRules?: unknown }).pushRules;
  if (rules === undefined || rules === null) return null;
  const rule = client.getRoomPushRule('global', roomId);
  return rule !== undefined && rule.enabled !== false && rule.actions.length === 0;
}

function toMxRoom(client: MatrixClient, room: Room, direct: Map<string, string>): MxRoom {
  const self = client.getSafeUserId();
  const others = room.getJoinedMembers().filter((m) => m.userId !== self);
  const directWith = direct.get(room.roomId);
  const members = others.map((m) => ({ userId: m.userId, displayName: m.name || null }));
  if (directWith && members.length === 0) members.push({ userId: directWith, displayName: null });
  const last = room.getLastActiveTimestamp();
  const peerRead = others.map((m) => receiptTs(room, m.userId)).filter((ts): ts is number => ts !== null);
  return {
    roomId: room.roomId,
    name: room.name || null,
    direct: directWith !== undefined,
    ...roomFactsOf({
      createSeen: room.currentState.getStateEvents('m.room.create', '') !== null,
      joinRule: (room.currentState.getStateEvents('m.room.join_rules', '')?.getContent() as
        | { join_rule?: unknown }
        | undefined)?.join_rule,
      encryptionSeen: room.hasEncryptionStateEvent(),
      joinedMembers: room.getJoinedMemberCount(),
    }),
    members,
    lastEventTs: last > 0 ? last : null,
    readUpToTs: receiptTs(room, self),
    peerReadUpToTs: peerRead.length > 0 ? Math.max(...peerRead) : null,
    muted: mutedByRule(client, room.roomId),
    favourite: room.tags['m.favourite'] !== undefined,
  };
}

function firstSync(sdk: MatrixSdk, client: MatrixClient): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.removeListener(sdk.ClientEvent.Sync, onSync);
      reject(new MatrixSlowSyncError(FIRST_SYNC_TIMEOUT_MS / 1000));
    }, FIRST_SYNC_TIMEOUT_MS);
    const onSync = (
      state: SyncState,
      _previous: SyncState | null,
      data?: { error?: Error; fromCache?: boolean },
    ): void => {
      // The saved state only says what was; connected is who heard from the server.
      if (data?.fromCache) return;
      if (state === sdk.SyncState.Prepared || state === sdk.SyncState.Syncing) {
        clearTimeout(timer);
        client.removeListener(sdk.ClientEvent.Sync, onSync);
        resolve();
      } else if (state === sdk.SyncState.Error) {
        clearTimeout(timer);
        client.removeListener(sdk.ClientEvent.Sync, onSync);
        reject(data?.error ?? new Error('the first /sync failed'));
      }
    };
    client.on(sdk.ClientEvent.Sync, onSync);
  });
}

/**
 * What the running sync loop reports, after the first response (listeners attached earlier would
 * hear the initial room list as arrivals). A new event in a timeline is a wake-up; the SDK giving
 * up (`Error` after three failed polls, or at once on a dead token) closes the connection.
 */
function liveOf(
  sdk: MatrixSdk,
  client: MatrixClient,
  onConflict: (listener: () => void) => void,
): MatrixLive {
  const arrivals = new Set<() => void>();
  const closers = new Set<(end: { reason: string; loggedOut: boolean }) => void>();
  client.on(sdk.RoomEvent.Timeline, (_event, _room, toStart, _removed, data) => {
    if (toStart || data?.liveEvent === false) return;
    for (const listener of [...arrivals]) listener();
  });
  onConflict(() => {
    const reason = new MatrixKeysOutOfSyncError().message;
    for (const listener of [...closers]) listener({ reason, loggedOut: true });
  });
  client.on(sdk.ClientEvent.Sync, (state, _previous, data) => {
    if (state !== sdk.SyncState.Error) return;
    const error = data?.error as { errcode?: unknown; httpStatus?: unknown } | undefined;
    const reason =
      typeof error?.errcode === 'string'
        ? error.errcode
        : typeof error?.httpStatus === 'number'
          ? `HTTP ${error.httpStatus}`
          : 'sync error';
    for (const listener of [...closers]) listener({ reason, loggedOut: isLoggedOutError(error) });
  });
  return {
    onArrival: (listener) => {
      arrivals.add(listener);
      return () => arrivals.delete(listener);
    },
    onClosed: (listener) => {
      closers.add(listener);
    },
  };
}

/**
 * Who a message is encrypted FOR (ADR 0019 §4): every device of every joined member, verified or
 * not — the default of Element Web and of every client that does not make the person verify first.
 *
 * Both values happen to be the SDK's own defaults; they are set anyway, because "which devices can
 * read this" is not a thing to inherit silently. The other choice (`OnlySignedDevices`) drops
 * unverified devices from the key sharing, which means a message the person sent and their own
 * second client cannot read. That belongs behind a per-account setting the person turns on, not
 * here.
 */
async function setTrustPolicy(client: MatrixClient): Promise<void> {
  const crypto = client.getCrypto();
  if (crypto === undefined) throw new Error('the Matrix crypto did not start — nothing was sent or read');
  const { AllDevicesIsolationMode } = await import('matrix-js-sdk/lib/crypto-api/index.js');
  crypto.globalBlacklistUnverifiedDevices = false;
  crypto.setDeviceIsolationMode(new AllDevicesIsolationMode(false));
}

/** The one place matrix-js-sdk is constructed. */
export const connectMatrixClient: MatrixConnector = async (session) => {
  const release = claimAccount(session.accountId);
  try {
    try {
      return await connectGuarded(session, release);
    } catch (err) {
      if (!(err instanceof ResumeRefusedError)) throw err;
      // The saved state is gone by now, so this one asks for everything.
      return await connectGuarded(session, release);
    }
  } catch (err) {
    release();
    throw err;
  }
};

async function connectGuarded(session: MatrixSession, release: () => void): Promise<MatrixApi> {
  const sdk = await loadMatrixSdk();
  const { LoggerLevel, Tracing } = await import('@matrix-org/matrix-sdk-crypto-wasm');
  const snapshot = new IndexedDbSnapshot(
    ensureIndexedDb(),
    session.store,
    cryptoStorePrefix(session.accountId),
  );
  await snapshot.restore();

  // Saves never overlap (a checkpoint may still run when `close` asks for the last one), and the
  // first failure sticks: every later call — history, close — throws it. A crypto store that
  // could not be written is a device that silently forgets keys; that must stop the run.
  let saving: Promise<unknown> = Promise.resolve();
  let saveError: Error | null = null;
  const save = (): Promise<void> => {
    const next = saving.then(async () => {
      try {
        await snapshot.save();
      } catch (err) {
        saveError ??= new Error(
          `the Matrix crypto store could not be saved (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      if (saveError) throw saveError;
    });
    saving = next.catch(() => {});
    return next;
  };
  const refusedBefore = refusals.length;
  let keyConflict = false;
  const conflictListeners = new Set<() => void>();
  const baseFetch = session.fetch ?? globalThis.fetch.bind(globalThis);
  let settingUp = true;
  let refuseResume: (reason: Error) => void = () => {};
  const resumeRefused = new Promise<never>((_resolve, reject) => {
    refuseResume = reject;
  });
  // Nobody awaits it once the connection stands.
  resumeRefused.catch(() => {});
  const patientFetch = setupFetch(baseFetch, () => settingUp);
  const watchedFetch: typeof globalThis.fetch = async (input, init) => {
    const response = await patientFetch(input, init);
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    // The server does not take the saved token any more.
    if (isRefusedResume(url, response.status)) {
      savedSync.drop();
      refuseResume(new ResumeRefusedError(`HTTP ${response.status}`));
    }
    if (!response.ok && !keyConflict) {
      if (url.includes('/keys/upload') && response.status === 400) {
        const body = await response.clone().text().catch(() => '');
        if (isKeyUploadConflict(url, response.status, body)) {
          keyConflict = true;
          for (const listener of [...conflictListeners]) listener();
        }
      }
    }
    return response;
  };
  const healthy = (): void => {
    if (keyConflict) throw new MatrixKeysOutOfSyncError();
    if (saveError) throw saveError;
    const refused = refusals.slice(refusedBefore);
    if (refused.length > 0) throw new ReadOnlyViolation(refused[0]);
  };

  /**
   * The SDK's own store, with a checkpoint: `setSyncData` is awaited by the sync loop after a
   * response was processed — room keys handed to the crypto — and BEFORE the next /sync, which
   * is what acknowledges those to-device messages to the server. Saving here means no key is
   * ever acknowledged that is not on disk; a crash at any point loses nothing the server will not
   * deliver again.
   */
  class CheckpointStore extends sdk.MemoryStore {
    override async setSyncData(
      data: Parameters<InstanceType<MatrixSdk['MemoryStore']>['setSyncData']>[0],
    ): Promise<void> {
      await super.setSyncData(data);
      await save();
      // Only now: the token must not be ahead of the keys (see `saved-sync.ts`).
      savedSync.add(data);
      if (savedSync.due) savedSync.write();
    }

    override getSavedSync(): Promise<ISavedSync | null> {
      const once = saved;
      // Asked for once, at the start; a copy of every room need not stay in memory.
      saved = null;
      return Promise.resolve(once);
    }

    override getSavedSyncToken(): Promise<string | null> {
      return Promise.resolve(savedToken);
    }
  }

  const savedSync = new SavedSync(
    new sdk.SyncAccumulator({ maxTimelineEntries: 1 }),
    session.store,
    session.deviceId,
  );
  let saved = savedSync.load();
  const savedToken = saved?.nextBatch ?? null;

  // Closed by construction: read-only until `openSendWindow` is called, which only a granted
  // sender does, for only its permit's rooms, for only as long as it is open (ADR 0019 §5).
  const windows = new MatrixSendWindows();
  const client = sdk.createClient({
    baseUrl: session.homeserver,
    accessToken: session.accessToken,
    userId: session.userId,
    deviceId: session.deviceId,
    logger: quietLogger(),
    store: new CheckpointStore(),
    fetchFn: liveFetch(watchedFetch, windows),
  });
  let running = false;
  let stopping = false;
  client.on(sdk.ClientEvent.SyncUnexpectedError, () => {
    // While stopping, the crypto closes under a response that just came in: its keys are still on
    // the server, and the saved token is from before it. Otherwise the state has a gap.
    if (stopping) savedSync.stop();
    else savedSync.drop();
  });
  try {
    await client.initRustCrypto({
      useIndexedDB: true,
      cryptoDatabasePrefix: cryptoStorePrefix(session.accountId),
    });
    // The WASM logs through its own tracing, at debug level by default; it follows the same limit
    // as the JS logger, and its binding has no "off", so `silent` means errors only.
    const cryptoLevel: Record<SdkLogLevel, number> = {
      trace: LoggerLevel.Trace,
      debug: LoggerLevel.Debug,
      info: LoggerLevel.Info,
      warn: LoggerLevel.Warn,
      error: LoggerLevel.Error,
      silent: LoggerLevel.Error,
    };
    if (Tracing.isAvailable()) new Tracing(cryptoLevel[sdkLogLevel()]).turnOn();
    await setTrustPolicy(client);
    // The crypto just made a new Olm account and queued its one-time keys; they go to the server
    // during the first sync. Save now, so a process killed before the first checkpoint cannot
    // come back with a different account for the same device id (the server would refuse its
    // keys forever). Keys the crypto makes later are covered by the checkpoints after each sync.
    await save();
    const synced = firstSync(sdk, client);
    // If `startClient` throws first (dead token), nobody awaits `synced`, and its later rejection
    // would surface as an unhandled promise rejection; the await below still sees it.
    synced.catch(() => {});
    running = true;
    await client.startClient({
      initialSyncLimit: 1,
      lazyLoadMembers: true,
      // An omitted `set_presence` marks the user ONLINE on every /sync (client-server spec). The
      // read-only gate refuses such a request too; this keeps it from being attempted.
      disablePresence: true,
      // The default, said out loud: follow mode relies on a long poll, not on a short loop.
      pollTimeout: SYNC_POLL_TIMEOUT_MS,
    });
    await Promise.race([synced, resumeRefused]);
    settingUp = false;
    await save();
    healthy();
  } catch (caught) {
    const err = keyConflict ? new MatrixKeysOutOfSyncError() : caught;
    stopping = true;
    if (running) client.stopClient();
    const failedSave = await save().then(
      () => (savedSync.write(), null),
      (e: unknown) => e as Error,
    );
    savedSync.stop();
    if (failedSave && failedSave !== err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}; ${failedSave.message}`);
    }
    throw err;
  }

  const mapper = client.getEventMapper();
  const live = liveOf(sdk, client, (l) => conflictListeners.add(l));
  const roomOf = (roomId: string): Room => {
    const room = client.getRoom(roomId);
    if (room === null) {
      throw new Error(
        fmt(_('this device does not know the room {room} yet — nothing was sent'), { room: roomId }),
      );
    }
    return room;
  };
  const encrypt: MatrixEncrypt = {
    knownEncrypted: async (roomId) => {
      healthy();
      const crypto = client.getCrypto();
      if (crypto === undefined) return false;
      return crypto.isEncryptionEnabledInRoom(roomId);
    },
    prepare: async (roomId) => {
      healthy();
      client.getCrypto()?.prepareToEncrypt(roomOf(roomId));
    },
    sendMessage: async (roomId, content) => {
      healthy();
      // `sendEvent` encrypts by itself when the room is encrypted, and only then; this call site
      // never decides it. The cast is the SDK's typed event map, which wants a literal content
      // shape where curlew has already built the object.
      const response = await client.sendEvent(
        roomId,
        sdk.EventType.RoomMessage,
        content as unknown as RoomMessageEventContent,
      );
      // A save right after the send: `sendEvent` created or rotated the Megolm session, and a
      // process that died now would come back with a session the recipients already have.
      await save();
      healthy();
      return response.event_id;
    },
    openSendWindow: (rooms) => windows.openFor(rooms),
  };
  return {
    live,
    encrypt,
    userId: session.userId,
    listRooms: async () => {
      const direct = directRoomIds(client);
      return client
        .getRooms()
        .filter((room) => room.getMyMembership() === 'join')
        .map((room) => toMxRoom(client, room, direct));
    },
    messages: async (roomId, from, limit): Promise<MxMessagesPage> => {
      healthy();
      const response = await client.createMessagesRequest(roomId, from, limit, sdk.Direction.Backward);
      const events: MxEvent[] = [];
      for (const raw of response.chunk) {
        const event = mapper(raw);
        await client.decryptEventIfNeeded(event);
        events.push(toMxEvent(event));
      }
      const displayNames = new Map<string, string>();
      for (const state of response.state ?? []) {
        const name = (state.content as { displayname?: unknown } | undefined)?.displayname;
        if (state.type === 'm.room.member' && state.state_key && typeof name === 'string' && name) {
          displayNames.set(state.state_key, name);
        }
      }
      const room = client.getRoom(roomId);
      for (const event of events) {
        const name = room?.getMember(event.sender)?.name;
        if (!displayNames.has(event.sender) && name && name !== event.sender)
          displayNames.set(event.sender, name);
      }
      return { events, end: response.end ?? null, displayNames };
    },
    fetchEvent: async (roomId, eventId): Promise<MxEvent | null> => {
      healthy();
      let raw;
      try {
        raw = await client.fetchRoomEvent(roomId, eventId);
      } catch (err) {
        if ((err as { errcode?: string }).errcode === 'M_NOT_FOUND') return null;
        throw err;
      }
      const event = mapper(raw);
      await client.decryptEventIfNeeded(event);
      return toMxEvent(event);
    },
    close: async () => {
      try {
        stopping = true;
        client.stopClient();
        await save();
        savedSync.write();
        savedSync.stop();
        healthy();
      } finally {
        release();
      }
    },
  };
}
