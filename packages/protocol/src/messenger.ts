/**
 * The network-neutral side of the plugin API (ADR 0001, sections 1–5).
 *
 * Everything here describes a backend WITHOUT naming a network: what it can do (capabilities),
 * how its history survives (sync model), who takes part (participants with typed addresses) and
 * how a message wants to be shown (presentation kind). CLI, MCP and a later GUI read these
 * fields and hide what a backend cannot do, instead of branching on `backend === 'signal'`.
 *
 * Pure: no `gi://`, no `node:*`. The runtime port a backend implements is in `backend.ts`.
 */

import type { Mention } from './mention.ts';

/**
 * Version of the plugin API a backend was written against.
 *
 * Bumped on a breaking change to the port or the manifest. The registry refuses a backend whose
 * manifest names another version — loading it anyway would fail somewhere far from the cause.
 */
export const PLUGIN_API_VERSION = 1;

/** How a backend's history survives. The sync engine branches on this, never on the network. */
export type SyncModel =
  /** The server keeps the archive (IMAP, Telegram, Matrix, XMPP with MAM): the index is rebuildable. */
  | 'server-archive'
  /** Messages are gone from the server once delivered (Signal, WhatsApp): the local store is the only copy. */
  | 'delivery-only';

export const SYNC_MODELS: readonly SyncModel[] = ['server-archive', 'delivery-only'];

/**
 * The backup tier the message store takes under a sync model, in werkstatt's state-manifest
 * vocabulary: a server-archive index can be rebuilt (`derived`), a delivery-only store cannot
 * (`state`). Crypto stores of native backends are `secret` and are declared separately.
 */
export function storeTierFor(model: SyncModel): 'derived' | 'state' {
  return model === 'server-archive' ? 'derived' : 'state';
}

/** What a backend can do. Every field is a promise the frontends rely on to show or hide a feature. */
export interface BackendCapabilities {
  edits: boolean;
  reactions: boolean;
  /** Can send an edit of the person's own message (a sender with `features.edits`). */
  editsOwn: boolean;
  /** Can delete the person's own message for everyone (a sender with `features.deletes`). */
  deletesOwn: boolean;
  threads: boolean;
  readReceipts: boolean;
  groups: boolean;
  e2ee: boolean;
  /** Messages carry a subject line (mail). */
  subject: boolean;
  /** Messages live in server-side folders (mail). */
  folders: boolean;
  /** Messages can be sent with attachments. */
  attachments: boolean;
  /** The backend can fetch received attachments back from the network. */
  attachmentsRead: boolean;
  /** Messages can be sent as an answer to one message (`SendingMessage.replyTo`). */
  replies: boolean;
  /** The backend can fetch the profile picture of a chat or person (`openAvatars`). */
  avatars?: boolean;
  /** Can send a recorded voice note: the network's own voice note, or an audio file where it has none; a thread narrows it further. */
  voiceNotes?: boolean;
  /** The network has a location message; a place goes out as one (`parseLocationText`). Absent = false. */
  locations?: boolean;
  /** A file can carry a description for people who cannot see it (`SendingAttachment.description`). Absent = false. */
  descriptions?: boolean;
  /**
   * The network keeps a per-chat mute the person can read and write (ADR 0020). Absent = false.
   * An upper bound: the mute action is always offered, locally; this only says whether the network
   * is told.
   */
  mutes?: boolean;
  /** The network keeps a per-chat pin/favourite the person can read and write (ADR 0020). Absent = false. */
  pins?: boolean;
}

export const CAPABILITY_NAMES: ReadonlyArray<keyof BackendCapabilities> = [
  'edits',
  'reactions',
  'editsOwn',
  'deletesOwn',
  'threads',
  'readReceipts',
  'groups',
  'e2ee',
  'subject',
  'folders',
  'attachments',
  'attachmentsRead',
  'replies',
];

/** The kinds of address a participant can be reached at. */
export type AddressKind =
  | 'email'
  | 'phone'
  | 'telegram'
  | 'matrix'
  | 'jid'
  | 'signal'
  | 'whatsapp'
  | 'fediverse';

export const ADDRESS_KINDS: readonly AddressKind[] = [
  'email',
  'phone',
  'telegram',
  'matrix',
  'jid',
  'signal',
  'whatsapp',
  'fediverse',
];

/** One typed address. `value` is always in the canonical form `normalizeAddress` produces. */
export interface ParticipantAddress {
  kind: AddressKind;
  value: string;
}

/**
 * Bring an address into the one form it is compared and stored in, or return null when the
 * value is not an address of that kind at all.
 *
 * Deliberately conservative: it folds what the network itself treats as equal (case of a mail
 * domain, spacing in a phone number, the `@` of a Telegram handle, the resource of a JID) and
 * nothing more. Two addresses that normalize differently are two addresses.
 */
export function normalizeAddress(kind: AddressKind, raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  switch (kind) {
    case 'email': {
      const bare = value.replace(/^mailto:/i, '').replace(/^<|>$/g, '');
      const at = bare.lastIndexOf('@');
      if (at <= 0 || at === bare.length - 1 || /\s/.test(bare)) return null;
      // The local part is case-sensitive by RFC and case-insensitive in practice; every mail
      // provider a person uses folds it, and treating `Anna@` and `anna@` as two people is the
      // worse error for a per-person view.
      return bare.toLowerCase();
    }
    case 'phone': {
      // A number without country code stays national: `0151 …` does not merge with the E.164
      // `+49151 …` form, because which country it belongs to is not known here.
      const digits = value.replace(/^tel:/i, '').replace(/[\s\-./()]/g, '');
      const international = digits.startsWith('00') ? `+${digits.slice(2)}` : digits;
      return /^\+?\d{3,}$/.test(international) ? international : null;
    }
    case 'telegram': {
      const handle = value.replace(/^@/, '');
      // Telegram usernames: 5–32 of [A-Za-z0-9_], case-insensitive. A numeric user id is also
      // accepted, since a contact without a username is only reachable by id.
      if (/^\d+$/.test(handle)) return handle;
      return /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(handle) ? handle.toLowerCase() : null;
    }
    case 'matrix': {
      // @localpart:server — the server name is case-insensitive (it is a host), the localpart
      // is lowercase by spec for every user id issued since v1.
      const m = /^@([^:\s]+):(\S+)$/.exec(value);
      return m ? `@${m[1].toLowerCase()}:${m[2].toLowerCase()}` : null;
    }
    case 'fediverse': {
      // @name@server, the way people write it. Names are case-insensitive on every known server.
      const m = /^@?([^@\s,/]+)@([^@\s,/:]+(?::\d+)?)$/.exec(value.replace(/^acct:/i, ''));
      return m ? `@${m[1].toLowerCase()}@${m[2].toLowerCase()}` : null;
    }
    case 'signal': {
      // A Signal identity beyond the phone number (a phone number is kind `phone`): the ACI
      // UUID, or a username `nickname.NN` (3–32 of [a-z0-9_], a dot, 2+ digits), both
      // case-insensitive.
      const id = value.replace(/^(aci|signal):/i, '');
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return id.toLowerCase();
      return /^[a-z_][a-z0-9_]{2,31}\.\d{2,}$/i.test(id) ? id.toLowerCase() : null;
    }
    case 'whatsapp': {
      // A WhatsApp user JID: `<digits>@s.whatsapp.net` (phone-based) or `<digits>@lid` (the
      // privacy id that hides the number). The device suffix (`:3`) names a device, not the
      // person, and bare digits are read as the phone form.
      const m = /^\+?(\d{5,})(?::\d+)?(?:@(s\.whatsapp\.net|c\.us|lid))?$/i.exec(value);
      if (!m) return null;
      const server = m[2]?.toLowerCase() === 'lid' ? 'lid' : 's.whatsapp.net';
      return `${m[1]}@${server}`;
    }
    case 'jid': {
      // A participant is a bare JID; the resource names one of their devices, not them.
      const bare = value.replace(/^xmpp:/i, '').split('/')[0];
      const at = bare.indexOf('@');
      if (at <= 0 || at === bare.length - 1 || /\s/.test(bare)) return null;
      return bare.toLowerCase();
    }
  }
}

/**
 * A national number (`0151 …`, canonical form) without its trunk zero: the part an international
 * form of the same line ends with. Null for any other shape, and for one too short to be a line
 * rather than a short code.
 */
export function nationalDigits(canonical: string): string | null {
  return /^0[1-9]\d{4,}$/.test(canonical) ? canonical.slice(1) : null;
}

/**
 * The national parts an international number (`+49151 …`) could have, one per country-code length
 * (1 to 3 digits): which length is right is not known without a numbering plan.
 */
export function nationalCandidates(canonical: string): string[] {
  if (!/^\+\d{6,}$/.test(canonical)) return [];
  return [1, 2, 3].map((k) => canonical.slice(1 + k)).filter((rest) => rest.length >= 5);
}

/**
 * Do two canonical phone numbers name one line? Equal ones do, and so does a national number
 * from an address book (`0151 …`) and the international form a network delivers (`+49151 …`).
 * The country is not checked, so this is for matching what the person already has, never for
 * deciding where to send.
 */
export function samePhone(a: string, b: string): boolean {
  if (a === b) return true;
  const national = nationalDigits(a) ?? nationalDigits(b);
  const international = a.startsWith('+') ? a : b.startsWith('+') ? b : null;
  return national !== null && international !== null && nationalCandidates(international).includes(national);
}

/** A person (or a group identity) taking part in a conversation. */
export interface Participant {
  /** Stable id within the local store. */
  id: string;
  displayName: string | null;
  /** Every known address of this person, across networks. */
  addresses: ParticipantAddress[];
  /** The EDS contact this participant is linked to, if any. */
  contactUid: string | null;
}

/**
 * How a message wants to be shown: a chat bubble, a document card (mail, invoice, newsletter), or
 * a notice — something the network reported about the conversation that nobody wrote (a contact's
 * safety number changed). A notice is never unread.
 */
export type PresentationKind = 'bubble' | 'document' | 'notice';

/**
 * Whether a conversation is between people or sent by a machine (ADR 0001 §1).
 * Conversational mail joins the conversation list; automated mail stays in the mailbox view.
 */
export type Classification = 'conversational' | 'automated';

/** Why a message was classified the way it was — surfaced so a wrong call is easy to correct. */
export type ClassificationReason =
  /** The user set this sender explicitly. */
  | 'override'
  /** The user wrote in this thread. */
  | 'replied'
  /** The sender is in the address book. */
  | 'known-contact'
  /** List-Id, List-Unsubscribe, Auto-Submitted or Precedence marked it as bulk or machine mail. */
  | 'automated-header'
  /** A no-reply, bounce or notification address. */
  | 'no-reply-sender'
  /** Nobody known, no reply yet — held back until the user replies or adds the sender. */
  | 'unknown-sender'
  /**
   * Someone writing in a chat or group the user is in. A chat is a room the user joined or
   * accepted, so a stranger in it is a person, not a mailing list — unlike an unknown mail sender.
   */
  | 'chat-member'
  /** A one-way channel: the network itself marks it as broadcast, nobody can answer in it. */
  | 'broadcast'
  /** The network marks the sender as a bot. */
  | 'bot'
  /** Written by the user. */
  | 'self';

/** A conversation — a mail thread, a chat, a group — as every frontend sees it. */
export interface Conversation {
  id: string;
  /** Backend name from the manifest, e.g. `mail`. */
  backend: string;
  accountId: string;
  kind: 'direct' | 'group';
  title: string | null;
  /** The other participants — the user is not listed. */
  participants: Participant[];
  classification: Classification;
  classificationReason: ClassificationReason;
  firstMessageAt: string | null;
  lastMessageAt: string | null;
  messageCount: number;
  unreadCount: number;
  hasAttachments: boolean;
  /** Mail only: at least one message carries `Chat-Version: 1.0`; always false for other backends. */
  emailChat: boolean;
  /** The person muted it and the mute is in force (a lapsed `mutedUntil` counts as unmuted). Absent = false. */
  muted?: boolean;
  /** When the mute ends; null = until unmuted. */
  mutedUntil?: string | null;
  /** The person starred it. Absent = false. */
  favourite?: boolean;
  /** The person blocked its sender: new texts are stored read and never announced. Absent = false. */
  blocked?: boolean;
}

/**
 * Where a message lives in its backend, so a caller can fetch it in full through the
 * backend-specific tool. Mail uses `folder` + `uid` (what `mail_get_message` takes); every
 * other backend uses `remoteId`, the network's own opaque message id.
 */
export interface MessageRef {
  accountId: string;
  /** Backend name from the manifest; `loadAttachments` routes mail vs chat by this. */
  backend: string;
  /** Mail only: the mailbox the message is in. */
  folder?: string;
  /** Mail only: its IMAP UID within `folder`. */
  uid?: number;
  /** Every non-mail backend: the network's message id, opaque to curlew. */
  remoteId?: string;
}

/** One message inside a conversation. No body unless the caller asked for one. */
/** The people who reacted to a message with one emoji. */
export interface MessageReaction {
  emoji: string;
  count: number;
  /** The user is one of them. */
  own: boolean;
}

export interface ConversationMessage {
  id: string;
  conversationId: string;
  backend: string;
  presentation: PresentationKind;
  /** The sender's participant id, or null when it is the user. */
  senderId: string | null;
  senderName: string | null;
  senderAddress: ParticipantAddress | null;
  fromSelf: boolean;
  sentAt: string | null;
  subject: string | null;
  seen: boolean;
  hasAttachments: boolean;
  classification: Classification;
  classificationReason: ClassificationReason;
  ref: MessageRef;
  /**
   * Chat backends only (absent for mail): when the message was last edited, the network id of
   * the message it replies to, the thread or topic it belongs to, and — for the user's own
   * messages, on networks with read receipts — whether the other side has read it.
   */
  editedAt?: string | null;
  /** Named people in the text (chat backends that deliver mentions), as UTF-16 ranges of it. */
  mentions?: Mention[];
  replyToRemoteId?: string | null;
  /** The reply's target as its sender wrote it — matches the id a message was sent with. */
  replyToClientId?: string | null;
  /** The id the sender gave the message (XMPP's origin-id): what a reply to it names there. */
  clientId?: string | null;
  threadRemoteId?: string | null;
  /** The album this message belongs to (chat backends that group media), shared by its messages. */
  groupId?: string | null;
  readByPeer?: boolean;
  /**
   * The user's own chat messages, on networks that report delivery (SMS status reports): true once
   * the other side's device has the message, false once the network gave up delivering it, absent
   * while nothing is known.
   */
  deliveredToPeer?: boolean;
  /** Chat backends only: the reactions under the message, in the order they were first given. */
  reactions?: MessageReaction[];
  /** A notice's text (presentation `notice`) — always present for a notice, bodies or not. */
  notice?: string | null;
  /** Mail only: this message itself carries `Chat-Version: 1.0`. */
  emailChat: boolean;
  /** Mail only: the body is encrypted and cannot be shown; `bodyText` is empty. */
  encrypted?: boolean;
  /** Plain-text body — present only when explicitly requested. */
  bodyText?: string | null;
  bodyTruncated?: boolean;
}

/** The terms a user must see before a backend is enabled for the first time. */
export interface TermsNotice {
  /** One paragraph, shown verbatim. States the risk plainly (e.g. an unofficial protocol). */
  summary: string;
  /** Where the network's own terms are. */
  url?: string;
}

/** What a backend declares about itself — readable without constructing it. */
export interface BackendManifest {
  /** Registry key and config key: lowercase, `[a-z][a-z0-9-]*`. */
  name: string;
  displayName: string;
  /** The PLUGIN_API_VERSION it was built against. */
  pluginApi: number;
  capabilities: BackendCapabilities;
  syncModel: SyncModel;
  /** True when it carries a native addon (per-platform prebuilds). */
  native: boolean;
  /** The address kinds its participants are identified by. */
  addressKinds: AddressKind[];
  /** Shown on first enable. Null when there is nothing beyond the provider's usual terms. */
  terms: TermsNotice | null;
  /**
   * Sending writes the same local state the receive loop owns, so the two must never run at once.
   *
   * True for a backend whose send advances a cryptographic ratchet kept on disk (Signal): the
   * receive loop has the store open, and a second process writing it clobbers session state —
   * which costs the account's sessions, not just one message. The app serialises a send for such
   * a backend through the same receive lease, and refuses rather than racing. A backend that
   * sends over a stateless request (mail, Matrix, Telegram) leaves this unset.
   */
  sendSharesReceiveState?: boolean;
}

/**
 * Check a manifest before the registry accepts it. Returns every problem, not the first —
 * a plugin author fixing one error at a time against a registry is a slow loop.
 */
export function validateManifest(manifest: BackendManifest): string[] {
  const problems: string[] = [];
  if (!/^[a-z][a-z0-9-]*$/.test(manifest.name ?? '')) {
    problems.push(`name must match [a-z][a-z0-9-]*, got ${JSON.stringify(manifest.name)}`);
  }
  if (!manifest.displayName?.trim()) problems.push('displayName is empty');
  if (manifest.pluginApi !== PLUGIN_API_VERSION) {
    problems.push(`built for plugin API ${manifest.pluginApi}, this curlew speaks ${PLUGIN_API_VERSION}`);
  }
  if (!SYNC_MODELS.includes(manifest.syncModel)) {
    problems.push(`unknown sync model ${JSON.stringify(manifest.syncModel)}`);
  }
  for (const name of CAPABILITY_NAMES) {
    if (typeof manifest.capabilities?.[name] !== 'boolean')
      problems.push(`capability ${name} is not declared`);
  }
  if (!Array.isArray(manifest.addressKinds) || manifest.addressKinds.length === 0) {
    problems.push('addressKinds is empty — participants would be unaddressable');
  } else {
    for (const kind of manifest.addressKinds) {
      if (!ADDRESS_KINDS.includes(kind)) problems.push(`unknown address kind ${JSON.stringify(kind)}`);
    }
  }
  if (manifest.terms !== null && !manifest.terms?.summary?.trim()) {
    problems.push('terms is set but has no summary — pass null when there is nothing to show');
  }
  if (manifest.sendSharesReceiveState !== undefined && typeof manifest.sendSharesReceiveState !== 'boolean') {
    problems.push('sendSharesReceiveState is set but is not a boolean — omit it when sending is stateless');
  }
  return problems;
}
