/** Presentation rules for reading a conversation as a chat, without changing mail threading. */

import type { ConversationMessage, MessageReaction, MessageRef, ReplyTarget } from '@curlew/protocol';
import { _, fmt, _n, parseLocationText } from '@curlew/protocol';
import { normalizeSubject, type MessageCursor } from '@curlew/store';

import { protocolLabel, type ProtocolChoice } from './conversation-list-model.ts';
import { attachmentKind, type AttachmentKind } from './attachment-model.ts';

/** How many messages one page of history holds; a shorter page means the start was reached. */
export const PAGE_SIZE = 50;

export interface MailReplyTarget {
  messageId: string | null;
  references: string[];
}

export interface MailReply {
  subject: string;
  emailChat?: true;
  readReceipt?: true;
  inReplyTo?: string;
  references?: string[];
}

/** The name a subject shows for an account: the part before the `@` of its address, else the label. */
export function senderNameOf(label: string | undefined): string {
  const clean = label?.trim() ?? '';
  const at = clean.indexOf('@');
  return (at > 0 ? clean.slice(0, at) : clean).trim();
}

/**
 * Delta Chat spec 0.37: the subject of a chat message is `Message from <sender name>`, the same for
 * every message, so a plain mail client shows a neutral label and never the text of the chat.
 */
export function chatSubject(senderName: string): string {
  const name = senderName.trim();
  return name ? `Message from ${name}` : 'Message';
}

/** The subject of a first ordinary mail: the opening words, no chat label. */
function plainSubject(text: string): string {
  return text.trim().split(/\s+/).join(' ').slice(0, 60) || 'Message';
}

export function replySubject(subject: string | null): string {
  const clean = subject?.trim() || 'Chat';
  return /^re:/i.test(clean) ? clean : `Re: ${clean}`;
}

/**
 * A UI mail send carries the chat marker only for an account opted into Delta Chat; the subject
 * depends on whether the parent was already chat mail. Without the opt-in it is ordinary mail.
 */
export function composeMailReply(
  parent: ConversationMessage | null,
  target: MailReplyTarget | null,
  text: string,
  deltaChat: boolean,
  senderName = '',
  readReceipts = false,
): MailReply {
  const references = [
    ...new Set([...(target?.references ?? []), ...(target?.messageId ? [target.messageId] : [])]),
  ];
  return {
    // No earlier mail on this carrier means a first message, not a reply to anything.
    subject:
      parent === null || (deltaChat && parent.emailChat)
        ? deltaChat
          ? chatSubject(senderName)
          : plainSubject(text)
        : replySubject(parent.subject),
    ...(deltaChat ? { emailChat: true as const } : {}),
    // Only a thread whose peer already speaks Delta Chat is asked for receipts; plain mail never is.
    ...(deltaChat && readReceipts && parent?.emailChat ? { readReceipt: true as const } : {}),
    ...(target?.messageId ? { inReplyTo: target.messageId } : {}),
    ...(references.length > 0 ? { references } : {}),
  };
}

/**
 * Ordinary mail subjects appear only when the topic changes. Marked chat mail has a generic subject
 * for MUAs and never gets a repetitive heading in the bubble stream.
 */
export function subjectLabels(messages: readonly ConversationMessage[]): Map<string, string> {
  const labels = new Map<string, string>();
  let previous: string | null = null;
  for (const message of messages) {
    if (message.backend !== 'mail' || message.emailChat) continue;
    const normalized = normalizeSubject(message.subject);
    if (normalized !== previous && message.subject?.trim()) labels.set(message.id, message.subject.trim());
    previous = normalized;
  }
  return labels;
}

/** The cursor that asks for the page just before `message`. */
export function cursorOf(message: ConversationMessage): MessageCursor {
  return { sentAt: message.sentAt, id: message.id };
}

/** What an older page adds: the messages not shown yet, so an overlap never shows one twice. */
export function newOlder(
  shown: readonly ConversationMessage[],
  page: readonly ConversationMessage[],
): ConversationMessage[] {
  const have = new Set(shown.map((m) => m.id));
  return page.filter((m) => !have.has(m.id));
}

/** A run of consecutive bubbles that share a carrier; the badge sits on the run's first bubble. */
export interface ProtocolRun {
  backend: string;
}

/**
 * The ids of messages that open a new protocol run. Like sender runs in groups, a run ends when
 * the carrier changes; the first message of every run carries the protocol badge.
 */
export function protocolRunStarts(messages: readonly ConversationMessage[]): Map<string, ProtocolRun> {
  const runs = new Map<string, ProtocolRun>();
  let previous: string | null = null;
  for (const message of messages) {
    if (message.backend !== previous) runs.set(message.id, { backend: message.backend });
    previous = message.backend;
  }
  return runs;
}

/**
 * Divider texts for messages where the carrier changes from the previous one. The first message
 * starts fresh and gets no "Continuing via" line; every later switch does, once per switch.
 */
export function protocolDividers(messages: readonly ConversationMessage[]): Map<string, string> {
  const dividers = new Map<string, string>();
  for (let i = 1; i < messages.length; i++) {
    const current = messages[i]!;
    const previous = messages[i - 1]!;
    if (current.backend !== previous.backend) {
      dividers.set(
        current.id,
        fmt(_('Continuing via {protocol}'), { protocol: protocolLabel(current.backend) }),
      );
    }
  }
  return dividers;
}

/**
 * How far a protocol is trusted to carry a first message, lowest first: the open, federated
 * networks, then the closed ones whose operators we trust less. XMPP and Matrix share a rank.
 * A protocol not listed (mail) ranks after all of them, so it is never picked while a chat
 * protocol is on offer.
 */
const TRUST_RANK: Readonly<Record<string, number>> = {
  xmpp: 0,
  matrix: 0,
  signal: 1,
  // Open, but the operators of the servers can read a direct message.
  fediverse: 2,
  telegram: 2,
  whatsapp: 3,
  // Plaintext on the air and billed per text: never the default while another protocol reaches the person.
  sms: 4,
};

export function trustRank(backend: string): number {
  return TRUST_RANK[backend] ?? Object.keys(TRUST_RANK).length;
}

/** The most trusted choice; the first of equals keeps the list order. */
function mostTrustedChoice(choices: readonly ProtocolChoice[]): ProtocolChoice | null {
  let best: ProtocolChoice | null = null;
  for (const choice of choices) {
    if (best === null || trustRank(choice.backend) < trustRank(best.backend)) best = choice;
  }
  return best;
}

/**
 * The carrier of the last message, sent or received. With no history, or no choice for that
 * carrier any more, the most trusted protocol the person can be reached on.
 */
export function defaultProtocolChoice(
  messages: readonly ConversationMessage[],
  choices: ProtocolChoice[],
): ProtocolChoice | null {
  if (choices.length === 0) return null;
  const last = messages[messages.length - 1];
  if (!last) return mostTrustedChoice(choices);
  return (
    choices.find((c) => c.backend === last.backend && c.accountId === last.ref.accountId) ??
    choices.find((c) => c.backend === last.backend) ??
    mostTrustedChoice(choices)
  );
}

/**
 * The carrier a new-content feature goes through (ADR 0028 §3): the selected one when it can do it,
 * else the most trusted carrier that can, the first of equals keeping the list order. Null when no
 * carrier can. `choices` is what the person may use already: a pinned person has only the pinned one.
 */
export function carrierForFeature(
  selected: ProtocolChoice | null,
  choices: readonly ProtocolChoice[],
  can: (backend: string) => boolean,
): ProtocolChoice | null {
  if (selected && can(selected.backend)) return selected;
  return mostTrustedChoice(choices.filter((c) => can(c.backend)));
}

/**
 * The carrier `carrierForFeature` would switch to, or null while the selected one carries the feature
 * itself or none can.
 */
export function borrowedCarrier(
  selected: ProtocolChoice | null,
  choices: readonly ProtocolChoice[],
  can: (backend: string) => boolean,
): ProtocolChoice | null {
  const target = carrierForFeature(selected, choices, can);
  if (!target || !selected) return null;
  return target.backend === selected.backend && target.accountId === selected.accountId ? null : target;
}

/** The label of a control for new content; it names the network when that is not the selected one (ADR 0028 §4). */
export function viaLabel(action: string, borrowed: ProtocolChoice | null): string {
  if (!borrowed) return action;
  // TRANSLATORS: the button for something the chosen network cannot carry, e.g. "Attach a file · via Telegram".
  return fmt(_('{action} · via {protocol}'), { action, protocol: protocolLabel(borrowed.backend) });
}

export function dayOf(message: ConversationMessage): string {
  return message.sentAt?.slice(0, 10) ?? '';
}

/** The ids of the messages a day separator goes above; a message without a time follows the day before. */
export function dayStarts(messages: readonly ConversationMessage[]): Set<string> {
  const starts = new Set<string>();
  let previous = '';
  for (const message of messages) {
    const day = dayOf(message);
    if (day && day !== previous) starts.add(message.id);
    previous = day || previous;
  }
  return starts;
}

export interface BubbleText {
  text: string;
  clipped: boolean;
}

/**
 * The part of a body a bubble lays out at first. Wrapping is what costs: a hundred bubbles of a
 * few thousand characters each kept GTK busy for over twenty seconds, so a long body shows its
 * opening lines and the rest only when asked for. The fade clamps the height; this is the guard
 * under it, because a clamped label is still laid out in full.
 */
export function bubbleText(text: string, maxChars = 1500, maxLines = 30): BubbleText {
  let end = text.length;
  let lines = 0;
  for (let i = 0; i < text.length && i < maxChars; i++) {
    if (text[i] === '\n' && ++lines >= maxLines) {
      end = i;
      break;
    }
  }
  end = Math.min(end, maxChars);
  if (end >= text.length) return { text, clipped: false };
  return { text: text.slice(0, end).trimEnd(), clipped: true };
}

/**
 * The ids of the messages that open a run of bubbles from one sender in a group, with the name to
 * show above it. A run ends when the sender changes or the person's own message comes between;
 * direct chats, the person's own messages and notices carry no label. Computed over everything
 * that is loaded, so a page prepended in front corrects the run its newest message joins.
 */
export function senderRunStarts(
  messages: readonly ConversationMessage[],
  isGroup: boolean,
): Map<string, string> {
  const starts = new Map<string, string>();
  if (!isGroup) return starts;
  let previous: string | null = null;
  for (const message of messages) {
    const key = message.fromSelf || message.presentation === 'notice' ? null : senderKey(message);
    if (key !== null && key !== previous) starts.set(message.id, senderName(message));
    previous = key;
  }
  return starts;
}

function senderKey(message: ConversationMessage): string | null {
  return message.senderId ?? message.senderAddress?.value ?? message.senderName?.trim() ?? null;
}

/** The name a sender is shown under: the display name, else the address, else a placeholder. */
export function senderName(message: ConversationMessage): string {
  return message.senderName?.trim() || message.senderAddress?.value || _('Unknown sender');
}

/** What the index knows about one attachment: mail uses `section`, chats use `index`. */
export interface AttachmentInfo {
  filename: string | null;
  mimeType: string | null;
  size?: number | null;
  /** Position in the message; mail uses `section` instead. */
  index?: number;
  /** What the UI shows it as — from the backend or derived from the MIME type. */
  kind?: AttachmentKind;
  width?: number | null;
  height?: number | null;
  durationMs?: number | null;
  /** Delta Chat sticker: a borderless picture without a bubble. */
  sticker?: boolean;
  /** The message the part belongs to, when that is not the bubble's own: a folded album. */
  ref?: MessageRef;
  /** IMAP section (mail only): the key to fetch the bytes with. */
  section?: string;
  /**
   * The bytes are already on this machine, at this path: the file a pending send is carrying
   * (ADR 0021 §4). Nothing is fetched for such a part — the picture the person picked is shown
   * from their own disk — and nothing deletes it: the pending send owns it.
   */
  localPath?: string;
  /** True when the chat backend has a non-empty handle for this attachment (ADR 0010). */
  fetchable?: boolean;
  /**
   * True when the account's backend manifest declares `capabilities.attachmentsRead`. The window
   * must not offer to fetch an attachment the backend cannot serve (spec item 4).
   */
  backendCanFetch?: boolean;
  /** A small preview picture the index stored at sync (ADR 0017); null when the file is gone. */
  thumbPath?: string | null;
  /** The part's blurHash, the poster of last resort. */
  blurHash?: string | null;
  /** True when a backend can still fetch the thumbnail on its own. */
  thumbFetchable?: boolean;
  /** What its sender says it shows, for people who cannot see it. */
  description?: string | null;
}

/** A message as the view shows it, with the attachment parts the index lists for it. */
export interface ShownMessage extends ConversationMessage {
  attachments?: AttachmentInfo[];
}

const MAX_ATTACHMENT_LINES = 3;

export function attachmentLine(info: AttachmentInfo): string {
  const kind = attachmentKindName(info);
  return info.filename ? fmt(_('{kind}: {name}'), { kind, name: info.filename }) : kind;
}

function attachmentKindName(info: AttachmentInfo): string {
  const kind = info.kind ?? attachmentKind(info);
  if (kind === 'image') return _('Image');
  if (kind === 'video') return _('Video');
  if (kind === 'audio' || kind === 'voice') return _('Audio');
  if (info.filename) return _('File');
  return _('Attachment');
}

/** The lines that stand in for a message without text: what it carries, else just "Attachment". */
export function attachmentLines(attachments: readonly AttachmentInfo[] | undefined): string[] {
  if (!attachments || attachments.length === 0) return [_('Attachment')];
  const lines = attachments.slice(0, MAX_ATTACHMENT_LINES).map(attachmentLine);
  const more = attachments.length - lines.length;
  if (more > 0) lines.push(fmt(_n('and {n} more attachment', 'and {n} more attachments', more), { n: more }));
  return lines;
}

/** The most characters of a quoted message the quote block shows. */
const QUOTE_MAX_CHARS = 140;

export interface Quote {
  /** The quoted message's id, so the block can jump to it. */
  id: string;
  author: string;
  excerpt: string;
}

/**
 * The message `message` replies to, as the quote block shows it, or null when it replies to
 * nothing or the target is not among the `loaded` messages.
 */
export function quoteOf(message: ShownMessage, loaded: readonly ShownMessage[]): Quote | null {
  const target = message.replyToRemoteId;
  if (!target) return null;
  const quoted = loaded.find((candidate) => candidate.ref.remoteId === target && candidate.id !== message.id);
  if (!quoted) return null;
  return { id: quoted.id, ...describeQuoted(quoted) };
}

/** What a reaction chip shows (the count only when more than one person gave it) and says to a screen reader. */
export function reactionChip(reaction: MessageReaction): { text: string; tooltip: string } {
  const text = reaction.count > 1 ? `${reaction.emoji} ${reaction.count}` : reaction.emoji;
  const others = reaction.count - (reaction.own ? 1 : 0);
  const tooltip = reaction.own
    ? others > 0
      ? fmt(_n('You and {count} other', 'You and {count} others', others), { count: others })
      : _('You')
    : fmt(_n('{count} person', '{count} people', reaction.count), { count: reaction.count });
  return { text, tooltip };
}

/** The mark beside the time of the user's own message: what the network last reported about it. */
export interface DeliveryMark {
  icon: string;
  /** One style class: `accent` for read, `dim-label` for delivered, `error` for not delivered. */
  style: 'accent' | 'dim-label' | 'error';
  /** Tooltip and accessible name. */
  label: string;
}

/** Read beats delivered, and both beat a failure report: a message the other side read did arrive. */
export function deliveryMark(
  message: Pick<ConversationMessage, 'readByPeer' | 'deliveredToPeer'>,
): DeliveryMark | null {
  if (message.readByPeer) return { icon: 'object-select-symbolic', style: 'accent', label: _('Read') };
  if (message.deliveredToPeer === true)
    return { icon: 'object-select-symbolic', style: 'dim-label', label: _('Delivered') };
  if (message.deliveredToPeer === false)
    return { icon: 'dialog-warning-symbolic', style: 'error', label: _('Not delivered') };
  return null;
}

/** Who wrote a message and the first line of it, as a quote or the reply bar names it. */
function describeQuoted(quoted: ShownMessage): Omit<Quote, 'id'> {
  const line = quoted.bodyText
    ?.split('\n')
    .map((text) => text.trim())
    .find((text) => text !== '');
  const text = line ?? (quoted.hasAttachments ? attachmentLines(quoted.attachments)[0] : '') ?? '';
  const excerpt = text.length > QUOTE_MAX_CHARS ? `${text.slice(0, QUOTE_MAX_CHARS - 1).trimEnd()}…` : text;
  return { author: quoted.fromSelf ? _('You') : senderName(quoted), excerpt };
}

/** How much of the answered message a reply carries for networks that quote its content. */
const REPLY_TEXT_MAX_CHARS = 500;

/** The message a composer is about to answer, and the carrier that answer must go through. */
export interface ReplyDraft<C extends { backend: string; accountId: string }> {
  /** What `SendingMessage.replyTo` carries: the network's id of the message and, where held, the sender's own. */
  target: ReplyTarget;
  choice: C;
  author: string;
  excerpt: string;
}

/** The network id of a message and the carrier it travels on; what a reply or a reaction points at. */
export interface MessageHandle<C extends { backend: string; accountId: string }> {
  target: ReplyTarget;
  choice: C;
}

/**
 * The message's own carrier among `choices`, or null when `can` says its backend cannot do it,
 * the index holds no network id for it, or the conversation has no carrier on that account.
 * A reply or a reaction is a link inside one network, so it always goes out through that carrier.
 */
function handleOf<C extends { backend: string; accountId: string }>(
  message: ShownMessage,
  choices: readonly C[],
  can: (backend: string) => boolean,
): MessageHandle<C> | null {
  const remoteId = message.ref.remoteId;
  if (!remoteId || !can(message.backend)) return null;
  const choice = choices.find((c) => c.backend === message.backend && c.accountId === message.ref.accountId);
  if (!choice) return null;
  const clientId = message.clientId ?? undefined;
  const text = message.bodyText?.trim().slice(0, REPLY_TEXT_MAX_CHARS);
  const target: ReplyTarget = {
    remoteId,
    ...(clientId ? { clientId } : {}),
    ...(message.fromSelf ? { fromSelf: true } : {}),
    ...(text ? { text } : {}),
    ...(message.backend === 'mail' && message.emailChat ? { emailChat: true } : {}),
  };
  return { target, choice };
}

/** What answering `message` would be, or null when it cannot be answered (see `handleOf`). */
export function replyDraftOf<C extends { backend: string; accountId: string }>(
  message: ShownMessage,
  choices: readonly C[],
  canReply: (backend: string) => boolean,
): ReplyDraft<C> | null {
  // Mail has no network id: the reply names the message itself, and the mail composer threads it.
  const handle =
    message.backend === 'mail' && !message.ref.remoteId
      ? handleOf({ ...message, ref: { ...message.ref, remoteId: message.id } }, choices, canReply)
      : handleOf(message, choices, canReply);
  return handle ? { ...handle, ...describeQuoted(message) } : null;
}

/**
 * Whether a protocol takes reactions in this kind of chat. Telegram keeps Saved Messages for
 * Premium tags and refuses an ordinary reaction there, so the emoji row is not offered.
 */
export function reactionsOfferedIn(backend: string, selfChat: boolean): boolean {
  return !(backend === 'telegram' && selfChat);
}

/** What the person does to a message they sent, and what a protocol may close after a while. */
export type MessageChange = 'edit' | 'delete';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long after sending each protocol lets the person edit a message and delete it for
 * everyone. Only a window the protocol's own help pages state is listed, with the source:
 * - Signal: edit 24 h (support.signal.org/hc/articles/6255134251546), delete 24 h
 *   (support.signal.org/hc/articles/360050426432).
 * - WhatsApp: edit 15 min, delete for everyone 2 days (faq.whatsapp.com/26000068).
 * A protocol that is not listed states none: Delta Chat says "there is no time limit"
 * (delta.chat/en/help), Matrix replacements and redactions and XMPP corrections (XEP-0308) and
 * retractions (XEP-0424) carry none in their specifications, Mastodon edits and deletes at any
 * time. Telegram deletes in a private chat without limit; its edit window is set by the server
 * and not stated on a page we can cite, so the server refuses an old edit and says so.
 */
const CHANGE_WINDOWS_MS: Readonly<Record<string, Readonly<Record<MessageChange, number>>>> = {
  signal: { edit: DAY_MS, delete: DAY_MS },
  whatsapp: { edit: 15 * MINUTE_MS, delete: 2 * DAY_MS },
};

/**
 * Whether editing or deleting `message` is still open to the person. The time is the sender's,
 * an unknown one is not guessed at; a note to self has no window.
 */
export function changesOfferedFor(
  backend: string,
  change: MessageChange,
  message: Pick<ShownMessage, 'sentAt'>,
  selfChat: boolean,
  now: number,
): boolean {
  const window = CHANGE_WINDOWS_MS[backend]?.[change];
  if (window === undefined || selfChat || !message.sentAt) return true;
  const sent = Date.parse(message.sentAt);
  return Number.isNaN(sent) || now - sent <= window;
}

/** What reacting to `message` would go through, or null when it cannot be reacted to (see `handleOf`). */
export function reactHandleOf<C extends { backend: string; accountId: string }>(
  message: ShownMessage,
  choices: readonly C[],
  canReact: (backend: string) => boolean,
): MessageHandle<C> | null {
  return handleOf(message, choices, canReact);
}

/** What editing `message` would go through, or null when it cannot be edited (see `handleOf`). */
export function editHandleOf<C extends { backend: string; accountId: string }>(
  message: ShownMessage,
  choices: readonly C[],
  canEdit: (backend: string) => boolean,
): MessageHandle<C> | null {
  // Only text is edited: a message with a file keeps its file, and a place is no text to its network.
  return message.fromSelf &&
    !message.hasAttachments &&
    message.bodyText?.trim() &&
    !parseLocationText(message.bodyText)
    ? handleOf(message, choices, canEdit)
    : null;
}

/** What deleting `message` would go through, or null when it cannot be deleted (see `handleOf`). */
export function deleteHandleOf<C extends { backend: string; accountId: string }>(
  message: ShownMessage,
  choices: readonly C[],
  canDelete: (backend: string) => boolean,
): MessageHandle<C> | null {
  return message.fromSelf ? handleOf(message, choices, canDelete) : null;
}

/** The emoji the bubble menu offers first. */
export const QUICK_REACTIONS: readonly string[] = ['👍', '❤️', '😂', '😮', '😢', '🙏'];

/** Networks with fewer: a favourite in the Fediverse is a heart and nothing else (ADR 0029 §7). */
const ONLY_REACTIONS: Readonly<Record<string, readonly string[]>> = { fediverse: ['❤️'] };

/** The emoji offered for a message of `backend`. */
export function quickReactionsOf(backend: string): readonly string[] {
  return ONLY_REACTIONS[backend] ?? QUICK_REACTIONS;
}

/** What the person's reaction becomes: an emoji, or none (`previous` names the one taken back). */
export interface ReactionChange {
  emoji: string | null;
  previous?: string;
}

/** Tapping the emoji the person already gave takes it back; any other replaces their reaction. */
export function toggleOwnReaction(
  reactions: readonly MessageReaction[] | undefined,
  emoji: string,
): ReactionChange {
  const own = reactions?.find((r) => r.own)?.emoji;
  return own === emoji ? { emoji: null, previous: emoji } : { emoji };
}

/** The chips after the person's reaction became `emoji` (or none): what the window shows before the index is read again. */
export function withOwnReaction(
  reactions: readonly MessageReaction[] | undefined,
  emoji: string | null,
): MessageReaction[] {
  const rest: MessageReaction[] = [];
  for (const r of reactions ?? []) {
    if (!r.own) rest.push(r);
    else if (r.count > 1) rest.push({ ...r, count: r.count - 1, own: false });
  }
  if (emoji === null) return rest;
  const same = rest.findIndex((r) => r.emoji === emoji);
  if (same === -1) return [...rest, { emoji, count: 1, own: true }];
  return rest.map((r, i) => (i === same ? { ...r, count: r.count + 1, own: true } : r));
}

/** An edit the person sent that the network has not confirmed yet. */
export interface PendingEdit {
  bodyText: string;
  editedAt: string;
}

/**
 * `messages` with each in-flight edit laid over its message. A page read from the index while the
 * network still works on an edit holds the old text; shown as is, the bubble would jump back
 * before the edit even failed.
 */
export function withPendingEdits<M extends ConversationMessage>(
  messages: readonly M[],
  pending: ReadonlyMap<string, PendingEdit>,
): M[] {
  if (pending.size === 0) return [...messages];
  return messages.map((m) => {
    const edit = pending.get(m.id);
    return edit ? { ...m, bodyText: edit.bodyText, editedAt: edit.editedAt } : m;
  });
}

/** The most parts a Telegram album has: a folded bubble lists all of them. */
export const MAX_ALBUM_PARTS = 10;

function sameAlbum(a: ShownMessage, b: ShownMessage): boolean {
  return (
    !!a.groupId &&
    a.groupId === b.groupId &&
    a.conversationId === b.conversationId &&
    a.fromSelf === b.fromSelf &&
    senderKey(a) === senderKey(b)
  );
}

function withRefs(message: ShownMessage): AttachmentInfo[] {
  return (message.attachments ?? []).map((info) => ({ ...info, ref: info.ref ?? message.ref }));
}

/**
 * The messages of one album (consecutive, one sender, one `groupId`) as a single entry: the FIRST
 * message stands for it, so its id and time stay the cursor older pages are read before; it carries
 * every part with the message it came from, the delivery status of the last, and the caption is the
 * text of whichever part had one. Nothing else is merged and a message without a group is untouched.
 */
export function foldAlbums(messages: readonly ShownMessage[]): ShownMessage[] {
  const folded: ShownMessage[] = [];
  for (const message of messages) {
    const previous = folded[folded.length - 1];
    if (!previous || !sameAlbum(previous, message)) {
      folded.push(message);
      continue;
    }
    const captioned = message.bodyText?.trim() ? message : previous;
    folded[folded.length - 1] = {
      ...previous,
      seen: previous.seen && message.seen,
      hasAttachments: previous.hasAttachments || message.hasAttachments,
      attachments: [...withRefs(previous), ...withRefs(message)],
      bodyText: captioned.bodyText,
      bodyTruncated: captioned.bodyTruncated,
      editedAt: message.editedAt ?? previous.editedAt,
      readByPeer: message.readByPeer,
      deliveredToPeer: message.deliveredToPeer,
    };
  }
  return folded;
}

/** What a freshly read newest page changes in the messages the open chat already shows. */
export interface LiveChanges {
  /** Messages after the last shown one, in order. */
  added: ShownMessage[];
  /** Shown messages whose content differs (edit, reaction, read state, album part). */
  changed: ShownMessage[];
  /** Ids of shown messages the index no longer has. */
  removed: string[];
  /** The page does not continue the shown messages (a gap or a late arrival): show the chat anew. */
  rebuild: boolean;
}

const keyOf = (message: ConversationMessage): string => `${message.sentAt ?? ''}\u0000${message.id}`;

/**
 * Compares `fresh`, the newest page (already folded into albums), with `shown`, the messages on
 * screen (older pages included). Only the part of `shown` that `fresh` covers is compared, so the
 * older history already loaded is kept as it is.
 */
export function liveChanges(shown: readonly ShownMessage[], fresh: readonly ShownMessage[]): LiveChanges {
  const none: LiveChanges = { added: [], changed: [], removed: [], rebuild: false };
  if (fresh.length === 0 && shown.length === 0) return none;
  const have = new Map(shown.map((m) => [m.id, m]));
  const there = new Set(fresh.map((m) => m.id));
  const last = shown[shown.length - 1];
  if (!last) return { ...none, added: [...fresh] };
  // A full page may start after the last shown message: more arrived than one page holds.
  const anchor = fresh.findIndex((m) => m.id === last.id);
  const lastGone = anchor === -1;
  const bound = fresh.length < PAGE_SIZE || fresh.length === 0 ? '' : keyOf(fresh[0]!);
  const removed = shown.filter((m) => !there.has(m.id) && keyOf(m) >= bound).map((m) => m.id);
  const added = fresh.filter((m) => !have.has(m.id));
  const changed = fresh.filter((m) => {
    const old = have.get(m.id);
    return old !== undefined && JSON.stringify(old) !== JSON.stringify(m);
  });
  const lastKey = keyOf(last);
  const late = added.some((m) => keyOf(m) < lastKey);
  const gap = lastGone && !removed.includes(last.id) && added.length > 0;
  return { added, changed, removed, rebuild: late || gap };
}
