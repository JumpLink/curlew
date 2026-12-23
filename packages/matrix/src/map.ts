/**
 * Matrix events → the network-neutral chat driver types of `@curlew/protocol`.
 *
 * Pure: it reads the structural shapes in `api.ts`, so every rule here is tested against
 * synthetic events on both runtimes.
 *
 * The sequence number. The chat port walks each chat along a per-chat monotonic number;
 * Matrix has none a client can see (pagination tokens are opaque). `origin_server_ts` is used
 * instead: monotonic in timeline order in practice, and what every client sorts by. Two costs,
 * both accepted and handled where they bite: equal timestamps (a page is never cut between two
 * events of the same millisecond, see `session.ts`), and an event federated in late with an
 * older timestamp than the cursor, which an incremental run skips and the next full scan finds.
 */

import type {
  AttachmentKind,
  ChatAttachment,
  ChatEdit,
  ChatReaction,
  ChatInfo,
  ChatMessage,
  ChatPeer,
  Mention,
} from '@curlew/protocol';
import { locationText, normalizeAddress, normalizeMentions } from '@curlew/protocol';
import type { MxEvent, MxRoom } from './api.ts';
import { type EncryptedFile, parseEncryptedFile } from './attachment-crypto.ts';

/**
 * The chat sequence of an event: its `origin_server_ts` in milliseconds, like the other chat
 * backends. The store reads sequence columns exactly, so values above 2^31 are safe.
 */
export function seqOf(ts: number): number {
  return ts;
}

/** What an encrypted message this device holds no key for is stored as. Never the ciphertext. */
export const UNDECRYPTABLE_TEXT = '[encrypted message: this device has no key for it]';

/** Message types that carry a file. */
const FILE_MSGTYPES = new Set(['m.image', 'm.file', 'm.audio', 'm.video']);

type Content = Readonly<Record<string, unknown>>;

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function relatesTo(content: Content): Record<string, unknown> | null {
  const rel = content['m.relates_to'];
  return rel && typeof rel === 'object' ? (rel as Record<string, unknown>) : null;
}

export function toChatPeer(userId: string, displayName: string | null): ChatPeer {
  const value = normalizeAddress('matrix', userId);
  return {
    remoteId: userId,
    displayName,
    addresses: value ? [{ kind: 'matrix', value }] : [],
    // Matrix has no bot flag; bridges and bots are ordinary users to the protocol.
    bot: false,
  };
}

function roomFactsKnown(room: MxRoom): boolean {
  return room.isPublic != null || room.encrypted != null || room.memberCount != null;
}

/**
 * What the synced room state says about the room, with `null` for everything it does not say.
 * `createSeen` tells a room whose state arrived from one whose state did not (a room with no
 * `m.room.create` has nothing to read yet), so "no encryption event" counts as "not encrypted"
 * only when the state is there to be read.
 */
export function roomFactsOf(state: {
  createSeen: boolean;
  joinRule: unknown;
  encryptionSeen: boolean;
  joinedMembers: number;
}): Pick<MxRoom, 'isPublic' | 'encrypted' | 'memberCount'> {
  return {
    isPublic: typeof state.joinRule === 'string' && state.joinRule !== '' ? state.joinRule === 'public' : null,
    encrypted: state.createSeen || state.encryptionSeen ? state.encryptionSeen : null,
    memberCount: state.joinedMembers > 0 ? state.joinedMembers : null,
  };
}

export function toChatInfo(room: MxRoom): ChatInfo {
  return {
    remoteId: room.roomId,
    kind: room.direct ? 'direct' : 'group',
    title: room.name,
    // Like Telegram: a direct chat names the other person; a group's members join through the
    // messages they write (lazy-loaded rooms do not list every member up front).
    members: room.direct ? room.members.map((m) => toChatPeer(m.userId, m.displayName)) : [],
    ...(roomFactsKnown(room)
      ? {
          room: {
            public: room.isPublic ?? null,
            encrypted: room.encrypted ?? null,
            memberCount: room.memberCount ?? null,
          },
        }
      : {}),
    lastSeq: room.lastEventTs === null ? null : seqOf(room.lastEventTs),
    readInboxSeq: room.readUpToTs === null ? null : seqOf(room.readUpToTs),
    readOutboxSeq: room.peerReadUpToTs === null ? null : seqOf(room.peerReadUpToTs),
    ...(room.muted === undefined || room.muted === null ? {} : { mute: { muted: room.muted } }),
    ...(room.favourite === undefined ? {} : { pin: room.favourite }),
  };
}

/**
 * Strip the rich-reply fallback (`> <@a:b> quoted…` lines and a blank line) that older clients
 * put in front of a reply's body. The quote belongs to the replied-to message, not this one.
 */
export function stripReplyFallback(body: string): string {
  if (!body.startsWith('> ')) return body;
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i].startsWith('>')) i++;
  if (i < lines.length && lines[i] === '') i++;
  return lines.slice(i).join('\n');
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * The backend-private handle: the `mxc://` URI, the size the sender announced, and for a file
 * from an encrypted room the `file` object that carries its key.
 *
 * The key HAS to be here. The media repository hands the ciphertext to anyone who knows the URI,
 * and the only copy of the key is inside the encrypted event — which the index does not keep. A
 * handle without it names bytes nobody can read again.
 */
export function attachmentHandle(mxc: string, size: number | null, file?: EncryptedFile): string {
  return JSON.stringify({ mxc, size, ...(file === undefined ? {} : { file }) });
}

/** What a stored handle names, or null when it is not one this backend wrote. */
export function parseAttachmentHandle(
  handle: string,
): { mxc: string; size: number | null; file: EncryptedFile | null } | null {
  try {
    const value: unknown = JSON.parse(handle);
    if (typeof value !== 'object' || value === null) return null;
    const { mxc, size, file } = value as Record<string, unknown>;
    if (typeof mxc !== 'string' || !parseMxc(mxc)) return null;
    if (size !== null && (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)) return null;
    return { mxc, size, file: file === undefined ? null : parseEncryptedFile(file) };
  } catch {
    return null;
  }
}

/** `mxc://server/mediaId` split into its two parts, or null when it is anything else. */
export function parseMxc(uri: string): { server: string; mediaId: string } | null {
  const match = /^mxc:\/\/([^/\s?#]+)\/([^/\s?#]+)$/.exec(uri);
  return match ? { server: match[1]!, mediaId: match[2]! } : null;
}

export function attachmentKind(msgtype: string | null, mimeType: string | null, voice: boolean): AttachmentKind {
  if (voice) return 'voice';
  if (msgtype === 'm.image') return 'image';
  if (msgtype === 'm.video') return 'video';
  if (msgtype === 'm.audio') return 'audio';
  const major = mimeType?.split('/')[0];
  return major === 'image' ? 'image' : 'file';
}

/**
 * The one file an event carries — `content.url` in a clear room, `content.file` in an encrypted
 * one. The encrypted case keeps the key in the handle, because the event is the only place it
 * ever exists (ADR 0019 §6); without it the stored handle would name bytes nobody can read.
 */
function toChatAttachments(event: MxEvent): ChatAttachment[] | undefined {
  const content = event.content;
  const msgtype = str(content.msgtype);
  if (event.type !== 'm.sticker' && !(msgtype && FILE_MSGTYPES.has(msgtype))) return undefined;
  const encryptedFile = parseEncryptedFile(content.file);
  const url = encryptedFile?.url ?? str(content.url);
  if (url === null || !parseMxc(url)) return undefined;
  const info = content.info && typeof content.info === 'object' ? (content.info as Content) : {};
  const mimeType = str(info.mimetype);
  const size = num(info.size);
  const voice = content['org.matrix.msc3245.voice'] !== undefined || content['m.voice'] !== undefined;
  const filename = str(content.filename) ?? (event.type === 'm.sticker' ? null : messageText(content, false) === null ? str(content.body) : null);
  const duration = num(info.duration) ?? num((content['org.matrix.msc1767.audio'] as Content | undefined)?.duration);
  // The poster the sender attached (ADR 0017), encrypted alongside the file in an encrypted room.
  const thumbFile = parseEncryptedFile(info.thumbnail_file);
  const thumbUrl = thumbFile?.url ?? str(info.thumbnail_url);
  const blurHash = str(info['xyz.amorgan.blurhash']);
  return [
    {
      filename,
      mimeType,
      size,
      kind: event.type === 'm.sticker' ? 'image' : attachmentKind(msgtype, mimeType, voice),
      width: num(info.w),
      height: num(info.h),
      durationMs: duration === null ? null : Math.round(duration),
      handle: attachmentHandle(url, size, encryptedFile ?? undefined),
      ...(thumbUrl !== null && parseMxc(thumbUrl)
        ? { thumbHandle: attachmentHandle(thumbUrl, null, thumbFile ?? undefined) }
        : {}),
      ...(blurHash !== null ? { blurHash } : {}),
    },
  ];
}

/** The text a person wrote, or null for a bare file. */
export function messageText(content: Content, reply: boolean): string | null {
  const body = str(content.body);
  if (body === null) return null;
  const msgtype = str(content.msgtype);
  if (msgtype && FILE_MSGTYPES.has(msgtype)) {
    // Since v1.10 a file's `body` is its caption when a separate `filename` is given; before,
    // `body` is the file name — not something the person wrote.
    const filename = str(content.filename);
    return filename !== null && filename !== body ? body : null;
  }
  if (msgtype === 'm.location') return placeText(content) ?? body;
  return reply ? stripReplyFallback(body) : body;
}

/**
 * `m.location`: the point is in `geo_uri`. `body` is a sentence for clients that show no map, which
 * Element fills with the coordinates and the time; the name a person gave is in MSC3488's block.
 */
function placeText(content: Content): string | null {
  const [, latitude, longitude] = /^geo:(-?[\d.]+),(-?[\d.]+)/i.exec(str(content.geo_uri) ?? '') ?? [];
  if (latitude === undefined || longitude === undefined) return null;
  const block = content['m.location'] ?? content['org.matrix.msc3488.location'];
  const name = str((block as { description?: unknown } | null | undefined)?.description);
  return locationText({ name, latitude: Number(latitude), longitude: Number(longitude) });
}

const HTML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

function decodeEntities(html: string): string {
  return html.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return HTML_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** The user a pill link names: `https://matrix.to/#/@user:server` or `matrix:u/user:server`. */
function pillUser(href: string): string | null {
  const web = /^https:\/\/matrix\.to\/#\/([^?]+)/i.exec(href);
  const uri = /^matrix:u\/([^?]+)/i.exec(href);
  let id: string;
  try {
    if (web) id = decodeURIComponent(web[1]);
    else if (uri) id = `@${decodeURIComponent(uri[1])}`;
    else return null;
  } catch {
    return null;
  }
  return /^@[^:\s]+:\S+$/.test(id) ? id : null;
}

/**
 * The people a message names, as ranges of its plain `text`. A mention is a pill in the
 * `formatted_body` (a `matrix.to` link to a user) whose link text is found in `text`, in order;
 * with `m.mentions.user_ids` present, only the users it lists count. A mention with no pill or
 * whose text is not in the body has no place to show, so it is not offered (the text reads as
 * before).
 */
export function mentionsOf(content: Content, text: string | null, selfUserId: string): Mention[] | undefined {
  if (text === null || str(content.format) !== 'org.matrix.custom.html') return undefined;
  const formatted = str(content.formatted_body);
  if (formatted === null) return undefined;
  const meta = content['m.mentions'];
  const listed =
    meta && typeof meta === 'object' && Array.isArray((meta as Content).user_ids)
      ? new Set(((meta as Content).user_ids as unknown[]).filter((v): v is string => typeof v === 'string'))
      : null;
  const html = formatted.replace(/<mx-reply>[\s\S]*?<\/mx-reply>/i, '');
  const found: Mention[] = [];
  let cursor = 0;
  for (const match of html.matchAll(/<a\s[^>]*?href\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/a>/gi)) {
    const userId = pillUser(decodeEntities(match[1] ?? match[2] ?? ''));
    if (userId === null || (listed !== null && !listed.has(userId))) continue;
    const label = decodeEntities(match[3].replace(/<[^>]*>/g, ''));
    if (label === '') continue;
    const start = text.indexOf(label, cursor);
    if (start < 0) continue;
    cursor = start + label.length;
    found.push(userId === selfUserId ? { start, end: cursor, userId, self: true } : { start, end: cursor, userId });
  }
  return normalizeMentions(text, found);
}

/** An edit: the event replaces an earlier one's content. */
export function editOf(
  event: MxEvent,
  selfUserId = '',
): { target: string; text: string | null; mentions?: Mention[] } | null {
  if (event.type !== 'm.room.message' || event.redacted || event.undecryptable !== null) return null;
  const rel = relatesTo(event.content);
  if (rel?.rel_type !== 'm.replace') return null;
  const target = str(rel.event_id);
  const fresh = event.content['m.new_content'];
  if (!target || !fresh || typeof fresh !== 'object') return null;
  const text = messageText(fresh as Content, false);
  const mentions = mentionsOf(fresh as Content, text, selfUserId);
  return mentions ? { target, text, mentions } : { target, text };
}

/** A reaction: an `m.annotation` of a message, whose key is the emoji. */
export function reactionOf(event: MxEvent): { target: string; emoji: string } | null {
  if (event.type !== 'm.reaction' || event.redacted || event.undecryptable !== null) return null;
  const rel = relatesTo(event.content);
  if (rel?.rel_type !== 'm.annotation') return null;
  const target = str(rel.event_id);
  const emoji = str(rel.key);
  return target && emoji ? { target, emoji } : null;
}

/** The event a redaction removes, or null when the event is not a redaction. */
export function redactionTarget(event: MxEvent): string | null {
  if (event.type !== 'm.room.redaction') return null;
  return event.redacts ?? str(event.content.redacts);
}

/**
 * One event as a chat message, or null for everything that is not something a person wrote:
 * state (joins, names, power levels), reactions (see {@link reactionOf}), redactions, edits (applied to their target
 * instead), and an event whose content the server already stripped.
 */
export function toChatMessage(
  event: MxEvent,
  selfUserId: string,
  displayNames: ReadonlyMap<string, string>,
): ChatMessage | null {
  if (event.stateKey !== undefined || event.redacted) return null;
  // matrix-js-sdk dresses a failed decryption up as an `m.room.message` (`m.bad.encrypted`);
  // either way, nothing of the ciphertext is kept.
  const encrypted = event.type === 'm.room.encrypted' || event.undecryptable !== null;
  if (!encrypted && event.type !== 'm.room.message' && event.type !== 'm.sticker') return null;
  if (!encrypted && editOf(event)) return null;

  const rel = relatesTo(event.content);
  const inReply = rel?.['m.in_reply_to'];
  // In a thread the reply relation is only a fallback for clients without threads.
  const replyTo =
    rel?.is_falling_back !== true && inReply && typeof inReply === 'object'
      ? str((inReply as Record<string, unknown>).event_id)
      : null;
  const fromSelf = event.sender === selfUserId;
  const msgtype = str(event.content.msgtype);
  const text = encrypted ? UNDECRYPTABLE_TEXT : messageText(event.content, replyTo !== null);
  return {
    remoteId: event.eventId,
    seq: seqOf(event.ts),
    sentAt: new Date(event.ts).toISOString(),
    editedAt: null,
    sender: fromSelf ? null : toChatPeer(event.sender, displayNames.get(event.sender) ?? null),
    fromSelf,
    // On Matrix the event id IS the id a send returns, so it serves as the client id too: the
    // echo row the send path wrote (`local:<event id>`) is matched and dropped when the sync
    // brings the server's copy of the same event. Only own events — someone else's message has
    // no local row to replace, and a foreign id here would be a way to delete one.
    clientId: fromSelf ? event.eventId : null,
    text,
    mentions: encrypted ? undefined : mentionsOf(event.content, text, selfUserId),
    hasAttachments:
      !encrypted && (event.type === 'm.sticker' || (msgtype !== null && FILE_MSGTYPES.has(msgtype))),
    attachments: encrypted ? undefined : toChatAttachments(event),
    replyToRemoteId: replyTo,
    threadRemoteId: rel?.rel_type === 'm.thread' ? str(rel.event_id) : null,
  };
}

/** A page of events, sorted into what the chat engine writes. */
export interface MappedEvents {
  /** Oldest first, edits within the page already applied. */
  messages: ChatMessage[];
  /** Edits of messages NOT on this page — earlier ones, already stored. */
  edits: ChatEdit[];
  /** Messages the network reports removed (redacted). */
  retracted: string[];
  /** Reactions (`m.annotation`) in the page, oldest first, with the event that carries each. */
  reactions: ChatReaction[];
  /** Every redacted event id: a reaction stored under one is taken back. */
  retractedReactions: string[];
}

/**
 * Map a run of events (oldest first). An edit is applied to its target when the target is on the
 * page — the newest edit by the ORIGINAL sender wins; an edit by anyone else is ignored, as the
 * spec requires — and otherwise handed on as a `ChatEdit` for the stored message.
 */
export function mapEvents(
  events: ReadonlyArray<MxEvent>,
  selfUserId: string,
  displayNames: ReadonlyMap<string, string>,
): MappedEvents {
  const messages: ChatMessage[] = [];
  const byId = new Map<string, { message: ChatMessage; sender: string }>();
  const edits = new Map<string, ChatEdit>();
  const deleted: string[] = [];
  const reactions: ChatReaction[] = [];
  for (const event of events) {
    const removed = redactionTarget(event);
    if (removed) {
      deleted.push(removed);
      continue;
    }
    const reaction = reactionOf(event);
    if (reaction) {
      reactions.push({
        remoteId: reaction.target,
        reactor: event.sender === selfUserId ? null : event.sender,
        emoji: reaction.emoji,
        eventId: event.eventId,
      });
      continue;
    }
    const edit = editOf(event, selfUserId);
    if (edit) {
      const editedAt = new Date(event.ts).toISOString();
      const own = byId.get(edit.target);
      if (own) {
        if (own.sender === event.sender) {
          own.message.text = edit.text;
          own.message.mentions = edit.mentions;
          own.message.editedAt = editedAt;
        }
      } else {
        // Per target AND sender: a later edit by someone else must not displace the real one —
        // the store decides which sender counts, since only it knows the original's.
        const key = `${edit.target}\u0000${event.sender}`;
        const previous = edits.get(key);
        if (!previous || (previous.editedAt ?? '') <= editedAt) {
          edits.set(key, {
            remoteId: edit.target,
            text: edit.text,
            mentions: edit.mentions,
            editedAt,
            senderRemoteId: event.sender === selfUserId ? null : event.sender,
          });
        }
      }
      continue;
    }
    const message = toChatMessage(event, selfUserId, displayNames);
    if (!message) continue;
    messages.push(message);
    byId.set(message.remoteId, { message, sender: event.sender });
  }
  const gone = new Set(deleted);
  return {
    messages: messages.filter((m) => !gone.has(m.remoteId)),
    edits: [...edits.values()].filter((e) => !gone.has(e.remoteId)),
    retracted: deleted,
    reactions: reactions.filter((r) => !gone.has(r.eventId ?? '')),
    retractedReactions: deleted,
  };
}
