/**
 * The slice of an XMPP connection curlew uses — and nothing else.
 *
 * The session and the backend work on this interface; `client.ts` implements it on xmpp.js, and
 * a test implements it with synthetic stanzas. Read-only by construction: nothing here sends a
 * message, a presence, a marker or a receipt. Every method is an IQ query the server answers
 * for the user's own account or a room's public archive. What can send lives in `XmppLink`,
 * which only a handle opened with a grant (`GrantedXmppSession`) ever holds.
 */

import type { EncryptedStanza } from './omemo-stanza.ts';
import type {
  ArchivedEntry,
  Bookmark,
  OccupantPresence,
  ReplyRef,
  RoomInfo,
  RosterItem,
  XmlElement,
} from './stanza.ts';
import type { SlotRequest, UploadBody, UploadSlot } from './upload.ts';

export interface MamQuery {
  /** The archive to ask: null for the user's own, else a room's bare JID. */
  archive: string | null;
  /** Only the conversation with this JID (the user's own archive). */
  with?: string;
  /** Only entries at or after this time (ISO 8601). */
  start?: string;
  /** The page after this archive id. */
  after?: string;
  /** The page before this archive id; the empty string asks for the newest page. */
  before?: string;
  max: number;
}

export interface MamPage {
  /** Oldest first. */
  entries: ArchivedEntry[];
  /** No further page in the direction asked. */
  complete: boolean;
}

/** An error the server answered a query with — `condition` is the RFC 6120 condition name. */
export class XmppQueryError extends Error {
  readonly condition: string;

  constructor(condition: string, message?: string) {
    super(message ?? `the server answered ${condition}`);
    this.name = 'XmppQueryError';
    this.condition = condition;
  }
}

export interface XmppApi {
  /** The user's own bare JID. */
  readonly jid: string;
  roster(): Promise<RosterItem[]>;
  /** PEP bookmarks (XEP-0402), else the legacy private-storage ones (XEP-0048). */
  bookmarks(): Promise<Bookmark[]>;
  /** disco#info features of an entity (the user's own account for MAM support). */
  features(jid: string): Promise<Set<string>>;
  mam(query: MamQuery): Promise<MamPage>;
  /** The picture in the vCard of `jid` (XEP-0054), or null: none set, or the server does not tell us. */
  avatar(jid: string): Promise<{ bytes: Uint8Array; mimeType: string | null } | null>;
  close(): Promise<void>;
}

/** A room this connection is in: what it answered on the way, and the nick it gave us. */
export interface JoinedRoom {
  readonly info: RoomInfo;
  /**
   * The nick the room actually accepted. A room may hand out a different one than the one asked
   * for, and the archive's copy of our own messages carries THIS one as its occupant resource.
   */
  readonly nick: string;
  /** Who was present when we joined, including ourselves (XEP-0045 §7.2.2). */
  readonly occupants: readonly OccupantPresence[];
}

/**
 * A live connection: everything `XmppApi` does, plus the writes ADR 0004 puts behind
 * `xmpp.send`. Reached only through `XmppBackend.openGranted`; the sync path is typed `XmppApi`.
 */
export interface XmppLink extends XmppApi {
  /**
   * Send a stanza built by `chatMessage`. Resolves when it is written to the stream.
   *
   * `group` makes it a `groupchat` for a room (XEP-0045 §7.4) instead of a `chat`. It is the
   * caller's, not inferred from the address here: only the granted session knows whether the
   * address was asked about and joined, and guessing from the JID would send a `groupchat` to a
   * person the moment a contact's domain happened to look like a conference service.
   */
  sendChat(to: string, id: string, body: string, oobUrl?: string, reply?: ReplyRef, group?: boolean): Promise<void>;
  /** Send a reaction built by `reactionMessage`: the whole set of emoji for the message `target`. */
  sendReaction(
    to: string,
    id: string,
    target: string,
    emojis: readonly string[],
    group?: boolean,
  ): Promise<void>;
  /** Send a correction built by `correctionMessage`: the new body for the person's own message `target`. */
  sendCorrection(to: string, id: string, target: string, body: string, group?: boolean): Promise<void>;
  /** Send a retraction built by `retractionMessage` for the person's own message `target`. */
  sendRetraction(to: string, id: string, target: string, group?: boolean): Promise<void>;
  /**
   * What an address's disco#info says about it as a room, or null when it is not one (a contact).
   *
   * On `XmppLink` rather than `XmppApi` even though it only reads: the answer decides what the
   * next stanza looks like, and the read-only sync path has no next stanza. `features()` is the
   * generic disco for everyone else.
   */
  roomInfo(jid: string): Promise<RoomInfo | null>;
  /**
   * Enter a room under `nick` and resolve once the room confirmed us (status 110), with the
   * occupants it listed on the way. Throws when it refuses us, naming the RFC 6120 condition.
   *
   * A send into a room the session has not entered is dropped by the server, so this runs before
   * the first message — and only then: joining is presence, which other clients of the account
   * see, so it is not done merely to look at a room.
   */
  joinRoom(room: string, nick: string): Promise<JoinedRoom>;
  /** Leave a room (XEP-0045 §7.14); a room never entered is not an error. */
  leaveRoom(room: string, nick: string): Promise<void>;
  /**
   * The real bare JIDs of a room's members — owners, admins and members (XEP-0045 §9.5).
   *
   * Who a message has to be encrypted FOR, including the members who are offline, which is why
   * the affiliation lists are asked for and not just the occupants present. Empty when the room
   * will not tell us.
   */
  roomMembers(room: string): Promise<string[]>;
  /**
   * The same for an OMEMO message (`encryptedChatMessage`). `fallback` is the plaintext body
   * clients without OMEMO show — a notice that something arrived, never the message.
   *
   * A separate method rather than an option on `sendChat`, because the two carry different
   * things: a caller that has an `EncryptedStanza` has no body to pass, and a caller that has a
   * body must not be able to send it by accident once encryption was asked for.
   */
  sendEncrypted(
    to: string,
    id: string,
    encrypted: EncryptedStanza,
    fallback?: string,
    reply?: ReplyRef,
    group?: boolean,
  ): Promise<void>;
  /**
   * Ask the account's upload service (XEP-0363) for a slot. Throws with the reason when the
   * server offers none, the file is over its limit, or it answers a slot curlew will not use.
   */
  uploadSlot(request: SlotRequest): Promise<UploadSlot>;
  /** PUT the bytes to a slot's `put` URL; throws unless the server answers 2xx. */
  putFile(slot: UploadSlot, file: UploadBody): Promise<void>;
  /**
   * `<iq type='get' to='jid'>` with a `<pubsub>` payload: the `<pubsub>` of the answer, or
   * undefined when the node does not exist. Sits here rather than on `XmppApi` because OMEMO's
   * reads and its publishes are one capability behind one grant (ADR 0006 §3) — a handle that
   * may fetch a bundle is a handle that announces this device.
   */
  pepGet(jid: string, payload: XmlElement): Promise<XmlElement | undefined>;
  /** `<iq type='set'>` to the account's own PEP service. Throws `XmppQueryError`. */
  pepSet(payload: XmlElement): Promise<void>;
  /** Enable carbons, then send the follow presence (available, show=away, priority -1: the person is not at the device when only the daemon runs). Throws when the server refuses carbons. */
  goAvailable(): Promise<void>;
  /** Called for every arrival hint (`isArrivalHint`). Returns the unsubscribe. */
  onArrival(listener: () => void): () => void;
  /** Called once when the connection is gone, with a reason that quotes no stanza. */
  onClosed(listener: (reason: string) => void): void;
}

/** What `curlew accounts add xmpp` asks for. */
export interface LoginPrompts {
  jid(): Promise<string>;
  password(): Promise<string>;
  /** Empty: discover the server from the JID's domain. */
  service(): Promise<string>;
  notify(message: string): void;
}
