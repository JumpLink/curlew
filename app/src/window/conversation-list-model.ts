/**
 * The combined conversation list: what is shown and in which order, with no widget in sight.
 *
 * One list across every messenger, organised by function (docs/design/ui.md): people and groups
 * as sections, protocol and account as filters. A conversation is asked what it IS (`kind`), never
 * "is this Signal?"; the backend name only picks the badge and the filter chip.
 */

import type { AddressKind, Conversation, ThreadFacts } from '@curlew/protocol';
import { _, _n, fmt } from '@curlew/protocol';
import { chatConversationId } from '@curlew/store';

import type { ContactChoice } from '../core/config.ts';
import { choiceFor, groupKey, type ContactChoices } from '../core/contact-choices.ts';
import type { SearchScope } from '../core/lib/search-scope.ts';
import { targetOf } from '../core/lib/chat-target.ts';
import { carrierOf, DELTA_CHAT } from '../core/visibility.ts';

export { targetOf };

export type SectionId = 'favourites' | 'unread' | 'people' | 'groups';

/** A conversation reduced to what a row needs. */
export interface ListEntry {
  id: string;
  /** Canonical threads behind this row; several for a direct-mail contact conversation. */
  conversationIds: string[];
  title: string;
  backend: string;
  accountId: string;
  kind: Conversation['kind'];
  unread: number;
  /** Muted by the person (every thread of a merged row). Absent = not muted. */
  muted?: boolean;
  /** Starred by the person (a merged row: any of its threads). Absent = not starred. */
  favourite?: boolean;
  /** The person blocked this sender (a merged row: every SMS thread of it). Absent = not blocked. */
  blocked?: boolean;
  lastMessageAt: string | null;
  /** Address the composer answers: the other person, or for a Matrix room its room id. */
  target: string | null;
  emailChat: boolean;
  /** What the index knows about the room behind a Matrix chat; null for every other backend. */
  room: RoomFacts | null;
  /** XMPP direct chat: the message XEPs the peer advertised; absent = unknown (nothing offered). */
  peerFeatures?: readonly string[];
  /**
   * For merged rows only: the child rows this presentation combines. A merged "Note to self"
   * carries every self-chat backend here; non-merged rows keep an empty array.
   */
  members: ListEntry[];
  /**
   * The directory participants this row stands for: one for a direct chat with one other person,
   * every person of a merged row, none for a group or a note to self.
   */
  personIds: string[];
  /** True when the person joined people the address book does not own together (a manual merge). */
  manual: boolean;
  /**
   * The backend the person pinned this merged row to, or null for automatic routing. Only a row
   * that joins several chats can be pinned; the composer, the picker and agents follow it.
   */
  pin: string | null;
  /**
   * The line under the title: the newest message, ready to show. Absent until the window has read
   * it from the index; it is never part of `Conversation`, so agents do not get it.
   */
  preview?: string;
  /** The preview when it is the person's unsent text (`withDrafts`); a search replaces the preview only. */
  draft?: string;
  /** True for the merged "Note to self" row: every chat in it is the person's own. */
  self?: boolean;
  /**
   * The picture the person chose for this contact: a file of their own, or the picture of one
   * part of a merged row (a member's `id`). Absent when they chose none.
   */
  picture?: { own: string } | { from: string };
  /** The people in the chat with their addresses, so a search can match a name or a number. */
  people?: SearchPerson[];
  /** A mail thread with one person: each of their mail addresses, because it can hold mail from every one. */
  mailAddresses?: string[];
  /** The members of a group the index knows, by name; absent for every other row. */
  groupMembers?: string[];
  /** The title before the person typed one of their own; set only on a row that has one. */
  automaticTitle?: string;
}

/** One participant reduced to what the search compares. */
export interface SearchPerson {
  name: string | null;
  addresses: string[];
}

/**
 * Groups of people the person merged by hand, each a list of participant ids. Local to this
 * machine; the address book is never written.
 */
export type PersonMerges = ReadonlyArray<ReadonlyArray<string>>;

/** Participant id to the backend that person is pinned to. Local to this machine. */
export type PersonPins = Readonly<Record<string, string>>;

/** One carrier the composer can send a merged row through. */
export interface ProtocolChoice {
  backend: string;
  accountId: string;
  /** The address or room id the selected protocol sends to. */
  target: string;
  label: string;
  icon: string;
}

/** The room facts the window uses (`listChatRooms`); `null` fields are unknown, never "no". */
export interface RoomFacts {
  chatId: string;
  public: boolean | null;
  encrypted: boolean | null;
  memberCount: number | null;
}

export interface Section {
  id: SectionId;
  title: string;
  entries: ListEntry[];
  /** Unread conversations in the section, shown on the header while it is collapsed. */
  unread: number;
}

export interface ListFilter {
  /** Empty = every protocol. */
  backends: ReadonlySet<string>;
  /**
   * Chosen accounts per protocol. A protocol with no choice shows every account; a choice narrows
   * only inside its own protocol, and counts only while that protocol is chosen.
   */
  accounts: ReadonlyMap<string, ReadonlySet<string>>;
  query: string;
  /**
   * Conversation id → a line of message text that contains the query. A conversation in here
   * passes the query even when its title does not, and its row shows the line.
   */
  hits?: ReadonlyMap<string, string>;
  /** What the query looks at; unset = everything. */
  scope?: SearchScope;
}

/** Shorter queries are matched against titles only: one letter would hit nearly every message. */
export const MIN_TEXT_QUERY = 2;

export const NO_FILTER: ListFilter = { backends: new Set(), accounts: new Map(), query: '' };

const PROTOCOLS: Record<string, { label: () => string; icon: string }> = {
  mail: { label: () => _('Mail'), icon: 'curlew-protocol-mail' },
  // Not a backend: a mail thread whose peer sent the chat marker, shown through `carrierOf`.
  [DELTA_CHAT]: { label: () => _('Delta Chat'), icon: 'curlew-protocol-deltachat' },
  xmpp: { label: () => _('XMPP'), icon: 'curlew-protocol-xmpp' },
  signal: { label: () => _('Signal'), icon: 'curlew-protocol-signal' },
  matrix: { label: () => _('Matrix'), icon: 'curlew-protocol-matrix' },
  fediverse: { label: () => _('Fediverse'), icon: 'curlew-protocol-fediverse' },
  telegram: { label: () => _('Telegram'), icon: 'curlew-protocol-telegram' },
  whatsapp: { label: () => _('WhatsApp'), icon: 'curlew-protocol-whatsapp' },
  sms: { label: () => _('SMS'), icon: 'curlew-protocol-sms' },
};

const FALLBACK_ICON = 'network-transmit-receive-symbolic';

/** The name a person knows the protocol by; an unknown backend shows its own name. */
export function protocolLabel(backend: string): string {
  return PROTOCOLS[backend]?.label() ?? backend;
}

/**
 * Our own coloured badge per protocol (`data/protocol-icons`), drawn after, not copied from, the protocols'
 * logos: they are trademarks. Colour never carries the meaning alone: every use has a label or tooltip.
 */
export function protocolIcon(backend: string): string {
  return PROTOCOLS[backend]?.icon ?? FALLBACK_ICON;
}

/**
 * The protocol a row is shown as: Delta Chat for an email chat, else its backend. Display only;
 * sending, pins and routes keep using `entry.backend`.
 */
export function entryCarrier(entry: ListEntry): string {
  const emailChat =
    entry.members.length > 0
      ? entry.members.some((m) => m.backend === entry.backend && m.emailChat)
      : entry.emailChat;
  return carrierOf(entry.backend, entry.accountId, emailChat);
}

/** The carriers of several rows, each once; one address that is both Delta Chat and plain mail counts as Delta Chat. */
export function carriersOf(entries: readonly ListEntry[]): string[] {
  const all = new Set(entries.map(entryCarrier));
  if (all.has(DELTA_CHAT)) all.delete('mail');
  return [...all];
}

const two = (n: number) => String(n).padStart(2, '0');

/**
 * A short time for the title line: `14:05` today, "Yesterday", else the ISO date. Locale-neutral
 * on purpose, so a German and an English window agree except for the one word.
 */
export function shortTime(iso: string | null, now: Date = new Date()): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const day = (d: Date) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  if (day(at) === day(now)) return `${two(at.getHours())}:${two(at.getMinutes())}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  return day(at) === day(yesterday) ? _('Yesterday') : day(at);
}

/** The clock time (`14:05`) of a message bubble: the day sits in the date pill, not in the bubble. */
export function clockTime(iso: string | null): string {
  if (!iso) return '';
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  return `${two(at.getHours())}:${two(at.getMinutes())}`;
}

/**
 * The account's own address when this conversation is the one the person writes to themselves
 * ("Note to self"), else null. Positive knowledge only, from what the index stores: a backend that
 * cannot tell from it answers null and the chat stays an ordinary one.
 *
 * The first test is exact and needs no participant: a chat's id is made from the backend, the
 * account and the chat's remote id, and the chat with oneself has the own user id as remote id.
 * The rules below remain for backends whose remote id is not known from the account. They read
 * the participants, which depend on the address book: a phone without the person's own contact
 * has other participants than a desktop with it, and the note to self must not hinge on that.
 *
 * - Signal: the chat with the account's own ACI is a direct chat with nobody else in it, and the
 *   ACI is the account id's suffix.
 * - XMPP, Matrix: the only participant carries the account's own JID / user id (`identity`).
 * - Telegram: Saved Messages is the chat with the own user id, which is the account id's suffix.
 * - WhatsApp: the account's own JIDs (`accounts.address`, written at sync time from the linked
 *   device's credentials; the account id is a registration id and the identity a display name, so
 *   neither helps). A direct chat whose only participant carries one of them. Without a stored
 *   JID the chat stays an ordinary one.
 */
export function selfAddressOf(conversation: Conversation, identity?: string): string | null {
  if (conversation.kind !== 'direct') return null;
  const { backend, accountId, participants } = conversation;
  const values = (kind: AddressKind): string[] =>
    participants.flatMap((p) => p.addresses.filter((a) => a.kind === kind).map((a) => a.value));
  const isChatOf = (remoteId: string) => conversation.id === chatConversationId(backend, accountId, remoteId);
  switch (backend) {
    case 'signal': {
      const aci = /^signal-(.+)$/.exec(accountId)?.[1];
      if (aci === undefined) return null;
      return isChatOf(aci) || participants.length === 0 ? aci : null;
    }
    case 'telegram': {
      const id = /^telegram-(\d+)$/.exec(accountId)?.[1];
      if (id === undefined) return null;
      return isChatOf(id) || (participants.length === 1 && values('telegram').includes(id)) ? id : null;
    }
    case 'whatsapp': {
      const own = ownJids(identity);
      const mine = [...own].find(isChatOf);
      if (mine !== undefined) return mine;
      if (own.size === 0 || participants.length !== 1) return null;
      const jids = values('whatsapp');
      return jids.some((v) => own.has(bareLower(v))) ? jids[0] : null;
    }
    case 'fediverse':
      // The chat with oneself is named after the account itself.
      return identity !== undefined && isChatOf(identity.trim()) ? identity.trim() : null;
    case 'xmpp':
    case 'matrix': {
      const own = identity?.trim().toLowerCase();
      if (!own) return null;
      if (backend === 'xmpp' && (isChatOf(identity!.trim()) || isChatOf(own))) return identity!.trim();
      if (participants.length !== 1) return null;
      const kind = backend === 'xmpp' ? 'jid' : 'matrix';
      return values(kind).some((v) => v.trim().toLowerCase() === own) ? identity!.trim() : null;
    }
    default:
      return null;
  }
}

/** `user@server`, lowercase, without a device suffix — how both the index and the account row spell a JID. */
function bareLower(jid: string): string {
  return jid
    .trim()
    .toLowerCase()
    .replace(/^([^@:\s]+):\d+@/, '$1@');
}

/** The user JIDs in a WhatsApp account's `address` (space-separated); a display name yields none. */
function ownJids(address: string | undefined): Set<string> {
  const jids = (address ?? '')
    .split(/\s+/)
    .map(bareLower)
    .filter((v) => /^\d+@(s\.whatsapp\.net|lid)$/.test(v));
  return new Set(jids);
}

/** The title a row shows: the stored one, else the people in it, else the first address. */
export function entryTitle(conversation: Conversation, identity?: string): string {
  if (selfAddressOf(conversation, identity) !== null) return _('Note to self');
  const names = conversation.participants
    .map((p) => p.displayName?.trim() || p.addresses[0]?.value || '')
    .filter((name) => name !== '');
  // A direct chat is a person, not its first mail subject. Groups keep their stored topic.
  if (conversation.kind === 'direct' && names.length > 0) return names.join(', ');
  const stored = conversation.title?.trim();
  if (stored) return stored;
  // A Signal member without a profile name is only an opaque ID; a list of those says nothing.
  const opaque = conversation.participants.filter(
    (p) => !p.displayName?.trim() && p.addresses[0]?.kind === 'signal',
  );
  if (conversation.kind === 'group' && opaque.length > 0) {
    const named = conversation.participants.length - opaque.length;
    if (named > 0)
      return conversation.participants
        .flatMap((p) => (p.displayName?.trim() ? [p.displayName.trim()] : []))
        .join(', ');
    return fmt(_n('Unnamed group · {count} member', 'Unnamed group · {count} members', opaque.length), {
      count: opaque.length,
    });
  }
  return names.length > 0 ? names.join(', ') : _('Unnamed conversation');
}

/** `identities`: account id → the address the account is known by, as the index stores it. */
export function toEntry(
  conversation: Conversation,
  identity?: string,
  room: RoomFacts | null = null,
  peerFeatures?: readonly string[],
): ListEntry {
  return {
    id: conversation.id,
    conversationIds: [conversation.id],
    title: entryTitle(conversation, identity),
    backend: conversation.backend,
    accountId: conversation.accountId,
    kind: conversation.kind,
    unread: Math.max(0, conversation.unreadCount),
    ...(conversation.muted ? { muted: true } : {}),
    ...(conversation.favourite ? { favourite: true } : {}),
    ...(conversation.blocked ? { blocked: true } : {}),
    lastMessageAt: conversation.lastMessageAt,
    target:
      conversation.backend === 'matrix' || (conversation.backend === 'sms' && room !== null)
        ? targetOf(conversation, room)
        : conversation.kind === 'group' &&
            (conversation.backend === 'telegram' ||
              conversation.backend === 'whatsapp' ||
              conversation.backend === 'xmpp' ||
              conversation.backend === 'signal')
          ? targetOf(conversation, room)
          : (selfAddressOf(conversation, identity) ?? targetOf(conversation)),
    emailChat: conversation.emailChat,
    room: conversation.backend === 'matrix' ? room : null,
    ...(peerFeatures ? { peerFeatures } : {}),
    members: [],
    personIds: personOf(conversation, identity) === null ? [] : [personOf(conversation, identity)!],
    manual: false,
    pin: null,
    people: conversation.participants.map((p) => ({
      name: p.displayName?.trim() || null,
      addresses: p.addresses.map((a) => a.value),
    })),
    ...(conversation.backend === 'mail' && conversation.kind === 'direct'
      ? {
          mailAddresses: conversation.participants.flatMap((p) =>
            p.addresses.filter((a) => a.kind === 'email').map((a) => a.value),
          ),
        }
      : {}),
    ...(conversation.kind === 'group' ? { groupMembers: memberNames(conversation) } : {}),
  };
}

/** The names of a group's other members, as the index has them; an address stands in for a missing name. */
function memberNames(conversation: Conversation): string[] {
  return conversation.participants
    .map((p) => p.displayName?.trim() || p.addresses[0]?.value || '')
    .filter((name) => name !== '');
}

/** The one other person of a direct chat, when the chat is not the note to self. */
function personOf(conversation: Conversation, identity?: string): string | null {
  if (conversation.kind !== 'direct' || conversation.participants.length !== 1) return null;
  if (selfAddressOf(conversation, identity) !== null) return null;
  return conversation.participants[0]!.id;
}

/**
 * Why the composer cannot be used in this conversation, or null when it can. A group no backend
 * can send to yet says so instead of losing the composer.
 *
 * An encrypted Matrix room is NOT blocked here any more (ADR 0019): the send is routed to the
 * daemon's live client, which encrypts it. Whether that daemon is running is not known in this
 * model and changes while the window is open, so the one place that can answer it answers it —
 * the send path, which refuses with a sentence naming the daemon rather than sending cleartext.
 * Greying the composer out on a guess would hide a room the person can in fact write in.
 */
export function composerBlock(entry: ListEntry): string | null {
  if (entry.pin !== null && protocolChoices(entry).length === 0) {
    return fmt(_('Only via {protocol}, which has no address for this person'), {
      protocol: protocolLabel(entry.pin),
    });
  }
  return unsupportedGroup(entry);
}

/** The line for a group chat nothing can send to yet; null for a chat that can send, or mail, which keeps its own rules. */
function unsupportedGroup(entry: ListEntry): string | null {
  if (canSend(entry) || entry.kind !== 'group') return null;
  switch (entry.backend) {
    case 'whatsapp':
      return _('This WhatsApp group is not ready to send to yet');
    case 'telegram':
      return _('This Telegram chat is not ready to send to yet');
    case 'xmpp':
      // A room curlew has no chat row for yet: it is listed from the bookmark, but the index has
      // not stored its chat id, so there is no address to send to until the next sync.
      return _('This XMPP room is not ready to send to yet');
    default:
      return null;
  }
}

/** True when the composer has at least one carrier it can send through. */
export function canSend(entry: ListEntry): boolean {
  if (entry.pin !== null) return true;
  if (entry.target !== null) return true;
  return entry.members.some((m) => m.target !== null);
}

/** The carriers a merged row can send through; empty for a non-merged row. */
export function protocolChoices(entry: ListEntry): ProtocolChoice[] {
  return entry.members
    .filter((m) => m.target !== null && (entry.pin === null || m.backend === entry.pin))
    .map((m) => ({
      backend: m.backend,
      accountId: m.accountId,
      target: m.target!,
      label: protocolLabel(m.backend),
      icon: protocolIcon(m.backend),
    }));
}

/**
 * What is known about the row's thread on `backend`. A merged row keeps the facts on its members, and
 * with two accounts of one network only what BOTH peers answered counts, since the caller names no account.
 */
export function threadFactsOf(entry: ListEntry, backend: string): ThreadFacts {
  const own = entry.members.filter((m) => m.backend === backend);
  const threads = own.length > 0 ? own : [entry];
  const known = threads.map((t) => t.peerFeatures);
  const peerFeatures = known.reduce((a, b) => a?.filter((feature) => b?.includes(feature)));
  return {
    backend,
    emailChat: threads.some((t) => t.emailChat),
    self: entry.self === true,
    kind: entry.kind,
    ...(peerFeatures ? { peerFeatures } : {}),
  };
}

/** The single carrier for a non-merged row, or the only member of a merged one. */
export function singleChoice(entry: ListEntry): ProtocolChoice | null {
  if (entry.pin !== null) return protocolChoices(entry)[0] ?? null;
  const source = entry.members.length === 1 ? entry.members[0]! : entry;
  if (source.target === null) return null;
  return {
    backend: source.backend,
    accountId: source.accountId,
    target: source.target,
    label: protocolLabel(source.backend),
    icon: protocolIcon(source.backend),
  };
}

/** One line of the route menu: "Automatic" (backend null) or one protocol the row can pin to. */
export interface RouteOption {
  backend: string | null;
  label: string;
  active: boolean;
}

/**
 * What the route menu of a merged person offers: automatic routing, then each protocol that has a
 * known address, in label order. Empty for a row that is not a merged person: nothing to pin.
 */
export function routeOptions(entry: ListEntry): RouteOption[] {
  if (entry.members.length < 2 || entry.personIds.length === 0) return [];
  const backends = new Set(entry.members.filter((m) => m.target !== null).map((m) => m.backend));
  if (entry.pin !== null) backends.add(entry.pin);
  const pins = [...backends]
    .map((backend) => ({
      backend,
      label: fmt(_('Only via {protocol}'), { protocol: protocolLabel(backend) }),
    }))
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((option) => ({ ...option, active: entry.pin === option.backend }));
  return [{ backend: null, label: _('Automatic'), active: entry.pin === null }, ...pins];
}

/**
 * The subtitle under a merged "Note to self" header: the protocols it can send through, each once,
 * in a fixed order. An ordinary row keeps the single protocol label.
 */
export function entryProtocolSubtitle(entry: ListEntry, accountLabels?: ReadonlyMap<string, string>): string {
  if (entry.members.length === 0) {
    // Mail is where several accounts of one kind are common, so a mail thread names the account it sends from.
    const account = entry.backend === 'mail' ? accountLabels?.get(entry.accountId) : undefined;
    return account
      ? `${protocolLabel(entryCarrier(entry))} · ${account}`
      : protocolLabel(entryCarrier(entry));
  }
  if (entry.pin !== null) return fmt(_('Only via {protocol}'), { protocol: protocolLabel(entry.pin) });
  const labels = carriersOf(entry.members).map(protocolLabel).sort();
  return labels.join(' · ');
}

/**
 * The subtitle for a list row. Ordinary rows show the account label if there is one, else the
 * protocol name; merged rows show one label per member the same way. The raw account id is never
 * surfaced because it is not text a person reads.
 */
export function listSubtitle(entry: ListEntry, accountLabels: ReadonlyMap<string, string>): string {
  if (entry.members.length === 0) {
    return accountLabels.get(entry.accountId) ?? protocolLabel(entryCarrier(entry));
  }
  const labels = [
    ...new Set(entry.members.map((m) => accountLabels.get(m.accountId) ?? protocolLabel(entryCarrier(m)))),
  ].sort();
  return labels.join(' · ');
}

/** What the store knows about a conversation's newest message; `MessagePreview` fits this. */
export interface PreviewSource {
  sentAt: string | null;
  fromSelf: boolean;
  body: string | null;
  subject: string | null;
  hasAttachments: boolean;
  senderName: string | null;
}

const PREVIEW_CHARS = 120;

export const oneLine = (text: string | null): string =>
  (text ?? '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .find((line) => line !== '') ?? '';

/**
 * The preview line of a row: the first non-blank line of the text, else the mail subject, else a
 * note that there is an attachment. Your own messages say "You", a group's say who wrote them.
 */
export function previewText(source: PreviewSource, group: boolean): string {
  let text = oneLine(source.body) || oneLine(source.subject);
  if (text === '' && source.hasAttachments) text = _('Attachment');
  if (text === '') return '';
  if (text.length > PREVIEW_CHARS) text = `${text.slice(0, PREVIEW_CHARS - 1).trimEnd()}…`;
  if (source.fromSelf) return fmt(_('You: {text}'), { text });
  const name = source.senderName?.trim();
  return group && name ? fmt(_('{name}: {text}'), { name, text }) : text;
}

/** The rows with their preview set from the newest message among the conversations each stands for. */
export function withPreviews(
  entries: readonly ListEntry[],
  previews: ReadonlyMap<string, PreviewSource>,
): ListEntry[] {
  return entries.map((entry) => {
    let newest: PreviewSource | null = null;
    for (const id of entry.conversationIds) {
      const candidate = previews.get(id);
      if (candidate && (newest === null || (candidate.sentAt ?? '') > (newest.sentAt ?? '')))
        newest = candidate;
    }
    const text = newest === null ? '' : previewText(newest, entry.kind !== 'direct');
    return text === '' ? entry : { ...entry, preview: text };
  });
}

/**
 * The small line above a Matrix room's composer: "Public room · 12 members". Only for a room
 * that is not a direct chat, and only once the homeserver has said whether it is public and how
 * many are in it — an unknown is left out, not guessed.
 */
export function roomHint(entry: ListEntry): string | null {
  const room = entry.room;
  if (!room || entry.kind === 'direct' || room.public === null || room.memberCount === null) return null;
  const count = room.memberCount;
  return room.public
    ? fmt(_n('Public room · {count} member', 'Public room · {count} members', count), { count })
    : fmt(_n('Room · {count} member', 'Room · {count} members', count), { count });
}

/** Stable id for the merged "Note to self" row. */
const NOTE_TO_SELF_ID = 'note-to-self';

/** One row that stands for several: the newest member decides the badge, time and preview. */
function mergeEntries(
  id: string,
  title: string,
  members: ListEntry[],
  manual = false,
  pin: string | null = null,
): ListEntry {
  const newestOf = (list: ListEntry[]) =>
    list.reduce((a, b) => ((a.lastMessageAt ?? '') >= (b.lastMessageAt ?? '') ? a : b));
  const newest = newestOf(members);
  // A pinned row shows the pinned network's badge; the time stays the real latest activity.
  const pinned = pin === null ? [] : members.filter((m) => m.backend === pin);
  const badge = pinned.length > 0 ? newestOf(pinned) : newest;
  return {
    id,
    conversationIds: members.flatMap((m) => m.conversationIds),
    title,
    backend: badge.backend,
    accountId: badge.accountId,
    kind: 'direct',
    unread: members.reduce((sum, m) => sum + m.unread, 0),
    ...(members.every((m) => m.muted === true) ? { muted: true } : {}),
    ...(members.some((m) => m.favourite === true) ? { favourite: true } : {}),
    ...(blockable(members).length > 0 && blockable(members).every((m) => m.blocked === true)
      ? { blocked: true }
      : {}),
    lastMessageAt: newest.lastMessageAt,
    target: null,
    emailChat: members.some((m) => m.emailChat),
    room: null,
    members,
    personIds: [...new Set(members.flatMap((m) => m.personIds))],
    manual,
    pin,
    people: members.flatMap((m) => m.people ?? []),
  };
}

/**
 * Rows of the same person become ONE row, whichever networks they came in on. Same person means
 * the same directory participant (what the address book positively owns) or two participants the
 * person merged by hand. Canonical conversations stay untouched: their ids travel with the row.
 */
export function mergePeople(
  entries: ListEntry[],
  merges: PersonMerges = [],
  pins: PersonPins = {},
): ListEntry[] {
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const up = parent.get(id);
    if (up === undefined || up === id) return id;
    const root = find(up);
    parent.set(id, root);
    return root;
  };
  for (const group of merges) {
    const [first, ...others] = group;
    if (first === undefined) continue;
    for (const other of others) parent.set(find(other), find(first));
  }
  const buckets = new Map<string, ListEntry[]>();
  const out: ListEntry[] = [];
  for (const entry of entries) {
    const person = entry.personIds[0];
    if (person === undefined) {
      out.push(entry);
      continue;
    }
    const key = find(person);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry);
    else {
      buckets.set(key, [entry]);
      // The bucket's row takes the place of its first entry, so the order of the list is kept.
      out.push(entry);
    }
  }
  return out
    .map((entry) => {
      const person = entry.personIds[0];
      const bucket = person === undefined ? undefined : buckets.get(find(person));
      if (!bucket || bucket.length < 2) return entry;
      if (bucket[0] !== entry) return null;
      const people = [...new Set(bucket.flatMap((m) => m.personIds))].sort();
      const newest = bucket.reduce((a, b) => ((a.lastMessageAt ?? '') >= (b.lastMessageAt ?? '') ? a : b));
      // Any id of the row may carry the pin; on a conflict the smallest id wins.
      const pinId = people.find((id) => pins[id] !== undefined);
      return mergeEntries(
        `person:${people[0]}`,
        newest.title,
        bucket,
        people.length > 1,
        pinId === undefined ? null : pins[pinId]!,
      );
    })
    .filter((entry): entry is ListEntry => entry !== null);
}

/**
 * Apply what the person chose for each contact: the name and picture of one part of a merged
 * row, or a picture of their own. A choice that names a part the row no longer has is ignored.
 */
export function withChoices(entries: ListEntry[], choices: ContactChoices): ListEntry[] {
  if (Object.keys(choices).length === 0) return entries;
  return entries.map((entry) => {
    const found = choiceOfEntry(choices, entry);
    if (!found) return entry;
    const looks = looksOf(found.choice, carriers(entry));
    return {
      ...entry,
      ...looks,
      ...(found.choice.title !== undefined ? { automaticTitle: entry.title } : {}),
    };
  });
}

/** The keys under which a row's choice lives: its people, or for a group its chat id. */
export const choiceIdsOf = (entry: ListEntry): string[] =>
  entry.personIds.length > 0 ? entry.personIds : entry.kind === 'group' ? [groupKey(entry.id)] : [];

/** The choice that belongs to a row, or null. */
export function choiceOfEntry(
  choices: ContactChoices,
  entry: ListEntry,
): { key: string; choice: ContactChoice } | null {
  const ids = choiceIdsOf(entry);
  return ids.length === 0 ? null : choiceFor(choices, ids);
}

/** What one choice changes on a row made of `parts`: the name and the picture, when it set them. */
export function looksOf(
  choice: ContactChoice,
  parts: ListEntry[],
): Partial<Pick<ListEntry, 'title' | 'picture'>> {
  const named = parts.find((m) => m.id === choice.name);
  const typed = choice.title !== undefined ? choice.title : undefined;
  const from = parts.find((m) => m.id === choice.picture);
  const picture = choice.own !== undefined ? { own: choice.own } : from ? { from: from.id } : undefined;
  return {
    ...(typed !== undefined ? { title: typed } : named ? { title: named.title } : {}),
    ...(picture ? { picture } : {}),
  };
}

/** Where a row's picture comes from: the person's own file, or one chat's profile picture. */
export type PictureSource = { kind: 'own'; file: string } | { kind: 'chat'; entry: ListEntry };

/**
 * The picture a row shows. The person's own beats the part they chose; without a choice a single
 * chat shows its own picture and a merged row the newest part whose network can serve one.
 */
export function pictureSource(
  entry: ListEntry,
  canFetch: (backend: string) => boolean,
): PictureSource | null {
  const picked = entry.picture;
  if (picked && 'own' in picked) return { kind: 'own', file: picked.own };
  const parts = carriers(entry);
  const usable = (m: ListEntry) => m.target !== null && canFetch(m.backend);
  const chosen = picked ? parts.find((m) => m.id === picked.from) : undefined;
  if (chosen && usable(chosen)) return { kind: 'chat', entry: chosen };
  const newest = [...parts]
    .filter(usable)
    .sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? ''))[0];
  return newest ? { kind: 'chat', entry: newest } : null;
}

/** Merge every self-chat into one row, newest message picking the visible protocol. */
function mergeSelfEntries(members: ListEntry[]): ListEntry {
  return { ...mergeEntries(NOTE_TO_SELF_ID, _('Note to self'), members), self: true };
}

/**
 * Direct mail threads with the same person become ONE presentation conversation. Canonical threads
 * stay untouched: their ids travel with the row, and replies still use RFC 5322 references.
 */
export function toEntries(
  conversations: Conversation[],
  showAllEmails = true,
  identities: ReadonlyMap<string, string> = new Map(),
  rooms: ReadonlyMap<string, RoomFacts> = new Map(),
  merges: PersonMerges = [],
  pins: PersonPins = {},
  choices: ContactChoices = {},
  peerFeatures: ReadonlyMap<string, readonly string[]> = new Map(),
): ListEntry[] {
  const entries: ListEntry[] = [];
  const mailContacts = new Map<string, ListEntry>();
  const selfEntries: ListEntry[] = [];
  for (const conversation of conversations) {
    if (conversation.backend === 'mail' && !showAllEmails && !conversation.emailChat) continue;
    const identity = identities.get(conversation.accountId);
    const entry = toEntry(
      conversation,
      identity,
      rooms.get(conversation.id) ?? null,
      peerFeatures.get(conversation.id),
    );
    if (selfAddressOf(conversation, identity) !== null) {
      selfEntries.push(entry);
      continue;
    }
    const participant = conversation.participants.length === 1 ? conversation.participants[0] : null;
    if (conversation.backend !== 'mail' || conversation.kind !== 'direct' || !participant || !entry.target) {
      entries.push(entry);
      continue;
    }
    const key = `${conversation.accountId}\u0000${participant.id}`;
    const existing = mailContacts.get(key);
    if (!existing) {
      entry.id = `mail-contact:${conversation.accountId}:${participant.id}`;
      mailContacts.set(key, entry);
      entries.push(entry);
      continue;
    }
    existing.conversationIds.push(conversation.id);
    existing.unread += entry.unread;
    existing.emailChat ||= entry.emailChat;
    if ((entry.lastMessageAt ?? '') > (existing.lastMessageAt ?? ''))
      existing.lastMessageAt = entry.lastMessageAt;
  }
  const people = withChoices(mergePeople(entries, merges, pins), choices);
  if (selfEntries.length > 0) people.push(mergeSelfEntries(selfEntries));
  return people;
}

/**
 * Unread in tiers (docs/design/ui.md). The index keeps one count, so only the grey count exists
 * today; the accent tier (a mention) and the dot (activity without a count) need data the
 * backends do not store yet.
 */
export type UnreadTier = 'count' | 'none';

export const unreadTier = (entry: ListEntry): UnreadTier => (entry.unread > 0 ? 'count' : 'none');

/** "99+" rather than a number that stretches the row. */
export const unreadText = (count: number): string => (count > 99 ? '99+' : String(count));

/** The rows that carry the chat: the members of a merged row, else the row itself. */
const carriers = (entry: ListEntry): ListEntry[] => (entry.members.length > 0 ? entry.members : [entry]);

const hitOf = (entry: ListEntry, filter: ListFilter): string | undefined => {
  for (const id of entry.conversationIds) {
    const line = filter.hits?.get(id);
    if (line !== undefined) return line;
  }
  return undefined;
};

/** Digits of a phone-like query in national-neutral form: `+49 151 1`, `0049151 1` and `0151 1` give `1511`-style tails. */
export function phoneDigits(text: string): string | null {
  const t = text.trim();
  if (!/^[+\d\s()\-./]+$/.test(t)) return null;
  let digits = t.replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  return digits.length >= 3 ? digits : null;
}

/** What a name-or-number search matched when the title did not: the field to show on the row. */
export function fieldHit(entry: ListEntry, rawQuery: string): string | undefined {
  const query = rawQuery.trim().toLowerCase();
  if (query === '') return undefined;
  const digits = phoneDigits(query);
  const handle = query.replace(/^@/, '');
  for (const person of carriers(entry).flatMap((c) => c.people ?? [])) {
    if (person.name?.toLowerCase().includes(query)) return person.name;
    for (const address of person.addresses) {
      if (digits !== null) {
        // A WhatsApp or Signal id is the number before the `@`.
        const local = address.split('@')[0] ?? '';
        let own = local.replace(/\D/g, '');
        if (own.startsWith('00')) own = own.slice(2);
        if (/^\+?[\d\s()\-./]+$/.test(local) && own.includes(digits)) return address;
      }
      if (handle !== '' && address.toLowerCase().includes(handle)) return address;
    }
  }
  return undefined;
}

const titleHit = (entry: ListEntry, query: string): boolean => entry.title.toLowerCase().includes(query);

export function matches(entry: ListEntry, filter: ListFilter): boolean {
  const query = filter.query.trim().toLowerCase();
  if (query !== '') {
    const scope = filter.scope ?? 'all';
    const byName = scope !== 'messages' && (titleHit(entry, query) || fieldHit(entry, query) !== undefined);
    const byText = scope !== 'names' && hitOf(entry, filter) !== undefined;
    if (!byName && !byText) return false;
  }
  // A merged row stays while any of its carriers passes the protocol and account filter.
  return carriers(entry).some((carrier) => {
    if (filter.backends.size > 0 && !filter.backends.has(carrier.backend)) return false;
    // Accounts narrow only within their own protocol, and only while that protocol is chosen.
    const own = filter.backends.has(carrier.backend) ? filter.accounts.get(carrier.backend) : undefined;
    return own === undefined || own.size === 0 || own.has(carrier.accountId);
  });
}

/** Newest first; an undated conversation sinks; the id keeps ties stable. */
function newestFirst(a: ListEntry, b: ListEntry): number {
  if (a.lastMessageAt !== b.lastMessageAt) {
    if (a.lastMessageAt === null) return 1;
    if (b.lastMessageAt === null) return -1;
    return a.lastMessageAt < b.lastMessageAt ? 1 : -1;
  }
  return a.id < b.id ? -1 : 1;
}

/** The sections that have something in them, people first. */
export function buildSections(entries: ListEntry[], filter: ListFilter = NO_FILTER): Section[] {
  // While searching, a row whose messages matched shows the matching line instead of the newest one.
  const searching = filter.query.trim() !== '';
  const shown = entries
    .filter((entry) => matches(entry, filter))
    .map((entry) => {
      if (!searching) return entry;
      const scope = filter.scope ?? 'all';
      const line = scope === 'names' ? undefined : hitOf(entry, filter);
      if (line !== undefined) return { ...entry, preview: oneLine(line) };
      // A match on a number or a name that is not the title: the row says which field matched.
      const query = filter.query.trim().toLowerCase();
      if (scope === 'messages' || titleHit(entry, query)) return entry;
      const field = fieldHit(entry, query);
      return field === undefined ? entry : { ...entry, preview: field };
    })
    .sort(newestFirst);
  // Starred chats lead, then everything unread, across protocols and merged contacts. Unread is a view on top,
  // not a home: the row stays in People or Groups too, so nobody has to look in two places for a
  // person (the same holds for favourites, #484).
  const defs: Array<{ id: SectionId; title: string; rows: ListEntry[] }> = [
    { id: 'favourites', title: _('Favourites'), rows: shown.filter((entry) => entry.favourite === true) },
    { id: 'unread', title: _('Unread'), rows: shown.filter((entry) => entry.unread > 0) },
    { id: 'people', title: _('People'), rows: shown.filter((entry) => entry.kind === 'direct') },
    { id: 'groups', title: _('Groups'), rows: shown.filter((entry) => entry.kind === 'group') },
  ];
  return defs
    .map(({ id, title, rows }) => ({
      id,
      title,
      entries: rows,
      unread: rows.filter((entry) => entry.unread > 0).length,
    }))
    .filter((section) => section.entries.length > 0);
}

/**
 * What the shell badge counts: unread chats that are not muted. The Unread view keeps a muted chat
 * (it is what is unread); the badge exists to pull the person in, and a muted chat does not (ADR 0020 §7).
 */
export function shellBadgeCount(entries: readonly ListEntry[]): number {
  return entries.filter((entry) => entry.unread > 0 && entry.muted !== true).length;
}

/** Which of a row's chats are muted; a merged contact is `all` only when every network's chat is. */
export interface MuteView {
  all: boolean;
  /** The networks the mute is on, by label. */
  on: string[];
}

export function muteView(entry: ListEntry): MuteView {
  const parts = carriers(entry);
  const muted = parts.filter((part) => part.muted === true);
  return {
    all: muted.length > 0 && muted.length === parts.length,
    on: carriersOf(muted).map(protocolLabel).sort(),
  };
}

/** What the bell on a row says; null when nothing of the row is muted. */
export function muteTooltip(entry: ListEntry): string | null {
  const view = muteView(entry);
  if (view.on.length === 0) return null;
  if (view.all) return _('Muted');
  return fmt(_('Muted on {networks}'), { networks: view.on.join(', ') });
}

/** What the star on a row says; null when the row is not a favourite. */
export function favouriteLabel(entry: ListEntry): string | null {
  return entry.favourite === true ? _('Favourite') : null;
}

/** The unread count as a screen reader says it: the muted state is part of it, not only a dimmed colour. */
export function unreadLabel(entry: ListEntry): string {
  const text = fmt(_n('{count} unread message', '{count} unread messages', entry.unread), {
    count: entry.unread,
  });
  const muted = muteTooltip(entry);
  return muted === null ? text : `${text}, ${muted}`;
}

export type MuteChoice = 'hour' | 'day' | 'week' | 'always';

/** The mute a choice stands for, as an absolute instant (null = until unmuted). */
export function muteUntil(choice: MuteChoice, now: Date = new Date()): string | null {
  const hours = { hour: 1, day: 24, week: 24 * 7 }[choice as 'hour' | 'day' | 'week'];
  return choice === 'always' ? null : new Date(now.getTime() + hours * 3_600_000).toISOString();
}

/** Protocols present in the list, for the filter chips; one chip is no filter, so it is not offered. */
export function backendChoices(entries: ListEntry[]): string[] {
  const found = [...new Set(entries.flatMap(carriers).map((entry) => entry.backend))].sort();
  return found.length > 1 ? found : [];
}

export interface AccountGroup {
  backend: string;
  accounts: string[];
}

/**
 * Account chips, grouped under their protocol. Offered only for a chosen protocol that holds more
 * than one account: account ids are not names a person reads, and one account is no choice.
 */
export function accountChoices(entries: ListEntry[], backends: ReadonlySet<string>): AccountGroup[] {
  const groups: AccountGroup[] = [];
  for (const backend of [...backends].sort()) {
    const accounts = [
      ...new Set(
        entries
          .flatMap(carriers)
          .filter((entry) => entry.backend === backend)
          .map((entry) => entry.accountId),
      ),
    ].sort();
    if (accounts.length > 1) groups.push({ backend, accounts });
  }
  return groups;
}

/** Account choices of protocols that are not chosen (any more) are dropped, in place. */
export function dropDeselectedAccounts(
  accounts: Map<string, Set<string>>,
  backends: ReadonlySet<string>,
): void {
  for (const backend of accounts.keys()) if (!backends.has(backend)) accounts.delete(backend);
}

/** Up to two letters for the avatar: first letters of the first two words. */
export function initials(title: string): string {
  const words = title
    .split(/\s+/)
    .map((word) => [...word.replace(/^[^\p{L}\p{N}]+/u, '')][0] ?? '')
    .filter((letter) => letter !== '');
  return words.slice(0, 2).join('').toUpperCase();
}

/**
 * The text an avatar derives its colour from. A note to self is titled in the interface language,
 * which would give it a different colour in every translation; its colour comes from this fixed
 * seed instead. Everything else keeps its title.
 */
export function avatarSeed(entry: Pick<ListEntry, 'title' | 'self'>): string {
  return entry.self === true || entry.title === _('Note to self') ? NOTE_TO_SELF_ID : entry.title;
}

/** The row's line is the person's unsent text, which it marks. */
export const isDraftShown = (entry: ListEntry): boolean =>
  entry.draft !== undefined && entry.preview === entry.draft;

/**
 * Everything a conversation row draws, in one string: two rows with the same key render the same
 * pixels, so a refresh keeps the widget instead of building it again (`list-diff-model.ts`).
 *
 * It is spelled out field by field rather than hashing the whole entry, because the entry carries
 * more than the row shows and a key that moves when the drawing does not would throw the widget
 * away for nothing. Everything `entryRow` in `conversation-list.ts` reads appears here.
 */
export function entryRowKey(
  entry: ListEntry,
  accountLabels: ReadonlyMap<string, string>,
  picking: boolean,
  picked: boolean,
  now: Date = new Date(),
): string {
  return [
    entry.id,
    entry.title,
    unreadTier(entry),
    unreadText(entry.unread),
    unreadLabel(entry),
    shortTime(entry.lastMessageAt, now),
    favouriteLabel(entry) ?? '',
    muteTooltip(entry) ?? '',
    // The row has a tooltip only once it has a preview, so no preview and an empty one differ.
    entry.preview === undefined ? '' : `=${entry.preview}`,
    isDraftShown(entry) ? 'draft' : '',
    listSubtitle(entry, accountLabels),
    avatarSeed(entry),
    initials(entry.title),
    protocolIcon(entryCarrier(entry)),
    picking ? 'pick' : '',
    picked ? 'on' : '',
  ].join('\u0000');
}

/** The same for a section header. */
export function sectionRowKey(section: Section, collapsed: boolean): string {
  return [section.id, section.title, String(section.unread), collapsed ? 'shut' : ''].join('\u0000');
}

export type RowAction =
  | 'select'
  | 'read'
  | 'unread'
  | 'favourite'
  | 'unfavourite'
  | 'mute'
  | 'unmute'
  | 'block'
  | 'unblock';

/** The SMS threads of a row: the only ones a block applies to. */
export function blockable(entries: readonly ListEntry[]): ListEntry[] {
  return entries.flatMap((e) => (e.members.length > 0 ? e.members : [e])).filter((e) => e.backend === 'sms');
}

/** What the row's context menu offers, in order; a label and the action it runs on the conversation. */
export function rowMenuItems(entry: ListEntry): Array<{ action: RowAction; label: string }> {
  return [
    { action: 'select', label: _('Select') },
    entry.unread > 0
      ? { action: 'read', label: _('Mark as Read') }
      : { action: 'unread', label: _('Mark as Unread') },
    entry.favourite === true
      ? { action: 'unfavourite', label: _('Remove from Favourites') }
      : { action: 'favourite', label: _('Add to Favourites') },
    muteView(entry).all ? { action: 'unmute', label: _('Unmute') } : { action: 'mute', label: _('Mute') },
    ...(blockable([entry]).length === 0
      ? []
      : [
          entry.blocked === true
            ? { action: 'unblock' as const, label: _('Unblock') }
            : { action: 'block' as const, label: _('Block') },
        ]),
  ];
}
