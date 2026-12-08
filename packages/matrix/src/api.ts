/**
 * The slice of Matrix curlew uses — and nothing else.
 *
 * Structural on purpose: `client.ts` fills these shapes from matrix-js-sdk, and a plain object
 * with synthetic events fills them in a test. That is what lets the mapping and the session be
 * unit-tested on Node and GJS with no homeserver, no account and no WASM.
 *
 * Read-only by construction, with ONE exception: `MatrixEncrypt`, which only a live client can
 * implement, because only the process holding the crypto store can produce an `m.room.encrypted`
 * (ADR 0019). It is optional, and a fake leaves it out — everything else here still runs with no
 * homeserver, no account and no WASM.
 */

/**
 * One timeline event as the CLIENT sees it: already decrypted where a key was available, so
 * `type`/`content` are the clear ones (`m.room.message`, not `m.room.encrypted`).
 */
export interface MxEvent {
  readonly eventId: string;
  readonly type: string;
  readonly sender: string;
  /** `origin_server_ts`, ms since the epoch. */
  readonly ts: number;
  /** State events carry a state key (even an empty one); timeline messages do not. */
  readonly stateKey?: string;
  readonly content: Readonly<Record<string, unknown>>;
  /** `m.room.redaction` only: the event it removes (top-level before room v11, in content after). */
  readonly redacts?: string;
  /** The server already stripped this event's content: it was redacted. */
  readonly redacted: boolean;
  /** Set when the event is encrypted and this device holds no key for it. */
  readonly undecryptable: string | null;
}

/** One joined room, as the list of chats needs it. */
export interface MxRoom {
  readonly roomId: string;
  readonly name: string | null;
  /** Listed in the user's `m.direct` account data. */
  readonly direct: boolean;
  /** The other members worth naming: for a direct chat, the other person. */
  readonly members: ReadonlyArray<{ readonly userId: string; readonly displayName: string | null }>;
  /**
   * `join_rule: public`, or null when the room's join rules were not in the synced state — never
   * a default: an unknown room is not reported as private.
   */
  readonly isPublic?: boolean | null;
  /** `m.room.encryption` state present; null when the room's state was not synced at all. */
  readonly encrypted?: boolean | null;
  /** Joined members the server counted, the user included; null when it did not say. */
  readonly memberCount?: number | null;
  /** `origin_server_ts` of the newest event the server reported, or null for an empty room. */
  readonly lastEventTs: number | null;
  /** How far the user has read, as a timestamp (null: unknown). */
  readonly readUpToTs: number | null;
  /** The account's `room` push rule for it silences the room; null when the rules were not synced. */
  readonly muted?: boolean | null;
  /** Whether the room carries the account's `m.favourite` tag. */
  readonly favourite?: boolean;
  /** How far the other side has read the user's messages, as a timestamp (null: unknown). */
  readonly peerReadUpToTs: number | null;
}

/** One page of `/messages`, newest first (it is always requested backwards). */
export interface MxMessagesPage {
  readonly events: ReadonlyArray<MxEvent>;
  /** Token for the next, older page; null when the room's start was reached. */
  readonly end: string | null;
  /** Display names of the senders on this page (lazy-loaded member state). */
  readonly displayNames: ReadonlyMap<string, string>;
}

/**
 * What a connection that STAYS open reports (the daemon's follow mode, ADR 0007 §5). The sync
 * loop that `connect` starts keeps long-polling `/sync` after the first response; this is how its
 * outcome reaches a caller without handing out the SDK.
 */
export interface MatrixLive {
  /**
   * Called when a `/sync` response brought a new timeline event. Only a WAKE-UP: the caller reads
   * through the same history walk `curlew sync` uses, so nothing here carries content.
   */
  onArrival(listener: () => void): () => void;
  /**
   * Called once when the sync loop gave up. `loggedOut` is the server saying this device's token
   * is gone (`M_UNKNOWN_TOKEN`, HTTP 401): retrying cannot help. `reason` is a name or an HTTP
   * status, never the SDK's message.
   */
  onClosed(listener: (end: { reason: string; loggedOut: boolean }) => void): void;
}

/**
 * The encrypting surface of a LIVE client (ADR 0019 §1): the Megolm session lives in the crypto
 * store, so the one process that opened it is the only one that can turn a message into an
 * `m.room.encrypted`. A sender built over plain HTTP has no such surface and refuses an encrypted
 * room instead of sending cleartext.
 *
 * Nothing here decides WHETHER a send is allowed — the permit and the send window do that; this
 * is only the encryption itself. The media upload is not here either: it is the same POST in an
 * encrypted room as in a clear one (ciphertext is still bytes), so it stays on the granted
 * sender's own transport, which is the only one allowed to upload at all.
 */
export interface MatrixEncrypt {
  /**
   * True when the crypto KNOWS this room is encrypted. That flag is persistent and cannot be
   * downgraded, so it is proof of encryption and survives a room whose state is not loaded.
   *
   * `false` is NOT proof of the opposite: a room the client has not seen answers false too. So a
   * caller that gets false must still ask the room's state before it sends anything in the clear
   * (ADR 0019 §3).
   */
  knownEncrypted(roomId: string): Promise<boolean>;
  /**
   * Fetch the members' device lists and share the room key, before the content event is built.
   * Only a head start: the send encrypts on its own too, this keeps the first message of a
   * session from waiting for the whole key exchange with the event already in hand.
   */
  prepare(roomId: string): Promise<void>;
  /**
   * Send one `m.room.message` through the live client, which encrypts it because the room asks
   * for it. Resolves with the event id the homeserver assigned.
   *
   * Only this one event type: a reaction, a redaction and a receipt are cleartext in Matrix by
   * design, and they keep using the plain HTTP path.
   */
  sendMessage(roomId: string, content: Record<string, unknown>): Promise<string>;
  /**
   * Open the send window for these rooms (ADR 0019 §5): until the returned function is called,
   * the live client's own fetch may PUT an `m.room.encrypted` into them, and nothing else.
   */
  openSendWindow(rooms: readonly string[]): () => void;
}

export interface MatrixApi {
  /** The logged-in user, `@local:server`. */
  readonly userId: string;
  /** Every room the user has JOINED. Invites are not accepted here: curlew only reads. */
  listRooms(): Promise<MxRoom[]>;
  /** One page backwards from `from` (null: from the newest event). */
  messages(roomId: string, from: string | null, limit: number): Promise<MxMessagesPage>;
  /**
   * One event by id, decrypted when a key is available now; null when the server no longer
   * returns it (deleted, or the user lost access).
   */
  fetchEvent(roomId: string, eventId: string): Promise<MxEvent | null>;
  /** Present on a real client: its sync loop keeps running until `close`. */
  readonly live?: MatrixLive;
  /** Present on a real client: it holds the crypto store, so it can encrypt a send. */
  readonly encrypt?: MatrixEncrypt;
  /** Stop syncing and persist the crypto store. Throws when the store could not be saved. */
  close(): Promise<void>;
}

/** What the password login needs from the user. */
export interface MatrixLoginPrompts {
  /** Password, or an access token the person already holds. */
  method(): Promise<'password' | 'token'>;
  /** The access token (`token` method only). */
  token(): Promise<string>;
  /** A homeserver URL (`https://…`) or a server name to discover it for (`example.org`). */
  homeserver(): Promise<string>;
  /** The user: `@local:server` or just the localpart. */
  user(): Promise<string>;
  password(): Promise<string>;
  /** Progress for the user. Never carries a secret. */
  notify(message: string): void;
}

/**
 * Which stored messages could not be decrypted, per room — so a later run can try them again once
 * a key has arrived. Kept in the account's secret file next to the crypto store it depends on:
 * the list only means something together with THAT store (a new device has other keys), and it
 * holds event and room ids only, never ciphertext.
 */
export interface UndecryptableLedger {
  load(): Map<string, string[]>;
  save(ledger: ReadonlyMap<string, readonly string[]>): void;
}
