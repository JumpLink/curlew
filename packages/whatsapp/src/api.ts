/**
 * The slice of Baileys curlew uses — and nothing else.
 *
 * Structural on purpose: Baileys' own objects (`WAMessage`, `Chat`, `Contact`, the event map)
 * satisfy these shapes, and so does a plain object in a test. That is what lets the mapping and
 * the receive path be unit-tested on Node and GJS against synthetic events, with no network, no
 * phone and no account.
 *
 * The RECEIVE handle is read-only by construction: `WaSocketHandle` has no method that sends a
 * message, a read receipt or a presence, so nothing reachable from a sync can write. (Baileys
 * itself still acknowledges each delivered message with a `delivery`/`inactive` receipt — every
 * linked device does, it is how the server knows it may forget the message. That is the grey
 * double tick, never the blue one; see `client.ts`.)
 *
 * Writing lives in a shape of its own, `WaSendSocketHandle`, which only `openSender` builds and
 * only behind a `whatsapp.send` grant (ADR 0004). Nothing converts one into the other.
 */

/** A protobuf `Long`, as protobufjs decodes 64-bit fields. */
export interface WaLong {
  toString(): string;
}

export type WaNumber = number | WaLong | null | undefined;

export interface WaMessageKey {
  remoteJid?: string | null;
  fromMe?: boolean | null;
  id?: string | null;
  participant?: string | null;
  /** The same chat under its other addressing (phone number ↔ LID), when the server sent it. */
  remoteJidAlt?: string;
  participantAlt?: string;
}

export interface WaContextInfo {
  stanzaId?: string | null;
  /** The people the text names: their JIDs; the text carries `@<user part>` for each. */
  mentionedJid?: ReadonlyArray<string> | null;
}

/** A media message: every one of them may carry a caption and a reply context. */
export interface WaMedia {
  caption?: string | null;
  fileName?: string | null;
  contextInfo?: WaContextInfo | null;
  /** The CDN pointer and the key that opens it; with these two the file can be fetched later. */
  url?: string | null;
  directPath?: string | null;
  mediaKey?: Uint8Array | null;
  /** SHA-256 of the plaintext, and its length: what a download is checked against. */
  fileSha256?: Uint8Array | null;
  fileLength?: WaNumber;
  mimetype?: string | null;
  width?: number | null;
  height?: number | null;
  /** Duration of a video, audio file or voice note. */
  seconds?: number | null;
  /** `audioMessage` only: a voice note rather than an audio file. */
  ptt?: boolean | null;
  /** Inline JPEG preview of an image or video (ADR 0017). */
  jpegThumbnail?: Uint8Array | null;
}

/** Baileys' media kinds: the one a key is derived for, so the one a download must name. */
export type WaMediaType = 'image' | 'video' | 'ptv' | 'audio' | 'document' | 'sticker';

/** What a download needs of a message: the CDN pointer and the key. */
export interface WaMediaSource {
  type: WaMediaType;
  mediaKey: Uint8Array;
  directPath: string | null;
  url: string | null;
}

/**
 * The decrypted bytes of one media file, in order. It needs no socket and no session — only the
 * key from the message — so a fetch opens nothing that holds the linked device. A failure carries
 * the HTTP status in `statusCode` when the CDN refused; the message is never shown (it quotes a
 * signed URL).
 */
export type WaMediaDownloader = (source: WaMediaSource) => Promise<AsyncIterable<Uint8Array>>;

export interface WaProtocolMessage {
  key?: WaMessageKey | null;
  /** 0 = REVOKE, 14 = MESSAGE_EDIT; the other types are protocol housekeeping. */
  type?: number | null;
  editedMessage?: WaMessageContent | null;
  timestampMs?: WaNumber;
}

/** `proto.IMessage`, reduced to the fields that carry what a person wrote. */
export interface WaMessageContent {
  conversation?: string | null;
  extendedTextMessage?: { text?: string | null; contextInfo?: WaContextInfo | null } | null;
  imageMessage?: WaMedia | null;
  videoMessage?: WaMedia | null;
  ptvMessage?: WaMedia | null;
  audioMessage?: WaMedia | null;
  documentMessage?: WaMedia | null;
  stickerMessage?: WaMedia | null;
  contactMessage?: { displayName?: string | null; contextInfo?: WaContextInfo | null } | null;
  contactsArrayMessage?: { displayName?: string | null } | null;
  locationMessage?: {
    name?: string | null;
    address?: string | null;
    degreesLatitude?: number | null;
    degreesLongitude?: number | null;
  } | null;
  liveLocationMessage?: {
    caption?: string | null;
    degreesLatitude?: number | null;
    degreesLongitude?: number | null;
  } | null;
  pollCreationMessage?: { name?: string | null } | null;
  pollCreationMessageV2?: { name?: string | null } | null;
  pollCreationMessageV3?: { name?: string | null } | null;
  protocolMessage?: WaProtocolMessage | null;
  /** An emoji reaction to the message `key` names; an empty `text` takes it back. */
  reactionMessage?: { key?: WaMessageKey | null; text?: string | null } | null;
  // Wrappers around the actual content.
  ephemeralMessage?: { message?: WaMessageContent | null } | null;
  viewOnceMessage?: { message?: WaMessageContent | null } | null;
  viewOnceMessageV2?: { message?: WaMessageContent | null } | null;
  viewOnceMessageV2Extension?: { message?: WaMessageContent | null } | null;
  documentWithCaptionMessage?: { message?: WaMessageContent | null } | null;
  editedMessage?: { message?: WaMessageContent | null } | null;
  deviceSentMessage?: { message?: WaMessageContent | null } | null;
}

export interface WaMessage {
  key: WaMessageKey;
  message?: WaMessageContent | null;
  /** Seconds since the epoch. */
  messageTimestamp?: WaNumber;
  pushName?: string | null;
  /** Set on notices (joins, "this message was deleted"); such a row carries no content. */
  messageStubType?: number | null;
  /** 4 = READ, 5 = PLAYED: for the user's own messages, the other side has seen them. */
  status?: number | null;
  /**
   * The reactions a history-sync message already carries: history sync folds each reaction into
   * the message it targets instead of sending it as a message of its own. `key` is the reaction's
   * own key, so it names who reacted.
   */
  reactions?: ReadonlyArray<{ key?: WaMessageKey | null; text?: string | null }> | null;
}

/** `Chat` (`proto.IConversation` plus Baileys' fields), as history sync and chat events carry it. */
export interface WaChat {
  id?: string | null;
  name?: string | null;
  displayName?: string | null;
  /** Absolute in a history sync; 0 in an update means "read on another device", -1 "marked unread". */
  unreadCount?: number | null;
  pnJid?: string | null;
  lidJid?: string | null;
  /** When the mute ends, ms since the epoch; -1 = without end, 0 or null = not muted. */
  muteEndTime?: number | null;
  /** When the chat was pinned (ms or s since the epoch, as Baileys reports it); null or 0 = not pinned. */
  pinned?: number | null;
}

export interface WaContact {
  id: string;
  lid?: string;
  phoneNumber?: string;
  /** The name the user saved in their address book. */
  name?: string;
  /** The name the contact set for themselves. */
  notify?: string;
  verifiedName?: string;
}

export interface WaGroup {
  id?: string;
  subject?: string;
  participants?: Array<{ id: string; lid?: string | null; phoneNumber?: string | null }>;
}

export interface WaLidMapping {
  lid: string;
  pn: string;
}

export interface WaConnectionUpdate {
  connection?: 'open' | 'connecting' | 'close';
  lastDisconnect?: { error?: unknown; date?: Date };
  qr?: string;
  receivedPendingNotifications?: boolean;
  isNewLogin?: boolean;
}

/** The events curlew listens to — a subset of Baileys' `BaileysEventMap`. */
export interface WaEventMap {
  'connection.update': WaConnectionUpdate;
  'creds.update': { accountSyncCounter?: number } & Record<string, unknown>;
  'messaging-history.set': {
    chats: WaChat[];
    contacts: WaContact[];
    messages: WaMessage[];
    lidPnMappings?: WaLidMapping[];
    isLatest?: boolean;
    progress?: number | null;
    syncType?: number | null;
  };
  'messaging-history.status': { syncType: number; status: 'complete' | 'paused'; explicit: boolean };
  'messages.upsert': { messages: WaMessage[]; type: 'notify' | 'append' };
  'messages.update': Array<{ key: WaMessageKey; update: { status?: number | null } }>;
  'messages.delete': { keys: WaMessageKey[] } | { jid: string; all: true };
  'message-receipt.update': Array<{
    key: WaMessageKey;
    receipt: { readTimestamp?: WaNumber; playedTimestamp?: WaNumber };
  }>;
  'chats.upsert': WaChat[];
  'chats.update': WaChat[];
  'chats.delete': string[];
  'contacts.upsert': WaContact[];
  'contacts.update': Array<Partial<WaContact>>;
  'groups.upsert': WaGroup[];
  'groups.update': Array<Partial<WaGroup>>;
  'lid-mapping.update': WaLidMapping;
}

export type WaEventName = keyof WaEventMap;

export interface WaEventEmitter {
  on<E extends WaEventName>(event: E, listener: (data: WaEventMap[E]) => void): void;
  off<E extends WaEventName>(event: E, listener: (data: WaEventMap[E]) => void): void;
}

/**
 * One socket: its events, the pairing-code request, and ending it. What a `SocketFactory`
 * returns. No send method is part of this shape, so nothing in curlew can call one.
 */
export interface WaSocketHandle {
  readonly ev: WaEventEmitter;
  /** Ask for an 8-character code to type on the phone instead of scanning a QR code. */
  requestPairingCode(phoneNumber: string): Promise<string>;
  /**
   * Close the connection: first emit every event Baileys still buffers, then close, then emit
   * `connection.update` `close`. Never logs the device out.
   */
  end(): void;
}

/**
 * The message a text answers. WhatsApp's quote carries the quoted content itself, which the
 * receiving clients show above the reply, so the text travels with the id.
 */
export interface WaQuote {
  id: string;
  fromMe: boolean;
  text: string;
}

/** The message a reaction is on, as WhatsApp keys it; `emoji` empty takes the reaction back. */
export interface WaReaction {
  id: string;
  fromMe: boolean;
  emoji: string;
}

/** What `sendMessage` hands back, reduced to what the send path reads off it. */
export interface WaSentMessage {
  key: WaMessageKey;
  /** The content as sent, with the media pointer and key; the echo of a file is read from it. */
  message?: WaMessageContent | null;
  /** Seconds since the epoch, as the server stamped it. */
  messageTimestamp?: WaNumber;
}

/** A file for `sendFile`: the bytes are read already. */
export interface WaOutgoingFile {
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
  /** Shown under a picture, a video or a document; an audio message has none. */
  caption?: string;
  /** Pixels of a picture or video, when known; sent so the receiver can lay the bubble out. */
  width?: number;
  height?: number;
  /** Whole seconds of a video or audio file; the receiver shows it as the duration. */
  seconds?: number;
  /** Send audio as a voice note (an Ogg Opus mono recording). */
  voice?: boolean;
}

/**
 * A socket that may ALSO send — the only shape in curlew with a send method.
 *
 * Deliberately NOT a `WaSocketHandle` with one more field: the read-only guarantee of the
 * receive path is structural (`WaSocketHandle` exposes no way to write), and a subtype would
 * make every receive-side variable a place a send handle could be put. Nothing but
 * `openSender` constructs one, and the handle it returns is wrapped in the permit gate of
 * `guard.ts` before anything can call it.
 */
export interface WaSendSocketHandle {
  readonly ev: WaEventEmitter;
  /**
   * Resolve once the socket is open and the device may write. Baileys' `sendNode` throws
   * `Connection Closed` while the WebSocket is not open yet, so every send waits for this.
   */
  ready(): Promise<void>;
  sendText(jid: string, text: string, quote?: WaQuote): Promise<WaSentMessage>;
  /** One file; Baileys encrypts it and uploads it to WhatsApp's media servers. */
  sendFile(jid: string, file: WaOutgoingFile): Promise<WaSentMessage>;
  /** One reaction on a message of the chat; WhatsApp keeps one per person, an empty emoji removes it. */
  sendReaction(jid: string, reaction: WaReaction): Promise<WaSentMessage>;
  /** Replace the text of the person's own message `id` of the chat. */
  editMessage(jid: string, id: string, text: string): Promise<WaSentMessage>;
  /** Delete the person's own message `id` of the chat for everyone (revoke). */
  deleteMessage(jid: string, id: string): Promise<WaSentMessage>;
  /**
   * Mark the chat's incoming message `id` read: the one write that tells the OTHER person (the
   * blue ticks), so a sender only calls it while read receipts are on.
   */
  markRead(jid: string, id: string, participant?: string): Promise<void>;
  /**
   * Mute the chat until `untilMs` (ms since the epoch; -1 = without end), or lift the mute with 0.
   * Account state (`chatModify`): the other person is told nothing.
   */
  setMute(jid: string, untilMs: number): Promise<void>;
  /** Pin or unpin the chat at the top of the list (`chatModify`, account state: no one is told). */
  setPin(jid: string, pinned: boolean): Promise<void>;
  /** The chats this connection has seen pinned — WhatsApp's pin limit is checked client-side. */
  pinnedJids(): ReadonlyArray<string>;
  /** Close without logging out, exactly like `WaSocketHandle.end`. */
  end(): void;
}

/**
 * `proto.WebMessageInfo.Status.SERVER_ACK` — WhatsApp has the message. The status a
 * `messages.update` carries for one of this account's own messages once the server took it; the
 * grey single tick. Anything below it (`PENDING`, `ERROR`) is not a confirmation.
 */
export const SERVER_ACK = 2;

/** Baileys' status code for "this device was logged out" (DisconnectReason.loggedOut). */
export const LOGGED_OUT = 401;
/** Baileys' status code for "reconnect now" — sent once right after pairing (restartRequired). */
export const RESTART_REQUIRED = 515;

/** The HTTP-style status of a disconnect error (a Boom), or null. */
export function disconnectStatus(update: WaConnectionUpdate): number | null {
  const error = update.lastDisconnect?.error as { output?: { statusCode?: unknown } } | undefined;
  const code = error?.output?.statusCode;
  return typeof code === 'number' ? code : null;
}

/** A disconnect reason fit for a message: the status and the error's own text, never data. */
export function disconnectReason(update: WaConnectionUpdate): string {
  const code = disconnectStatus(update);
  const error = update.lastDisconnect?.error;
  const text = error instanceof Error ? error.message : null;
  return [code !== null ? `status ${code}` : null, text].filter(Boolean).join(': ') || 'connection closed';
}

export function toNumber(value: WaNumber): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value.toString());
  return Number.isFinite(n) ? n : null;
}
