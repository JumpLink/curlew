// xmpp.js ships no types; the declarations must reach every program that bundles this package.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./xmpp-js.d.ts" />
/**
 * The XMPP grammar curlew reads — parsers and request builders, pure.
 *
 * Parsers take a structural `XmlElement`, which xmpp.js's (ltx) elements satisfy and which a
 * test gets by parsing a synthetic stanza. Builders return xmpp.js elements. No socket code here:
 * `client.ts` sends what is built here and hands back what arrived.
 */

import { codePointToUtf16 } from '@curlew/protocol';
import xml from '@xmpp/xml';

/** The slice of an ltx element the parsers read. */
export interface XmlElement {
  name: string;
  attrs: Record<string, string | undefined>;
  getChild(name: string, xmlns?: string): XmlElement | undefined;
  getChildren(name: string, xmlns?: string): XmlElement[];
  getChildText(name: string, xmlns?: string): string | null;
  text(): string;
}

export const NS = {
  mam: 'urn:xmpp:mam:2',
  rsm: 'http://jabber.org/protocol/rsm',
  forward: 'urn:xmpp:forward:0',
  delay: 'urn:xmpp:delay',
  data: 'jabber:x:data',
  roster: 'jabber:iq:roster',
  discoInfo: 'http://jabber.org/protocol/disco#info',
  vcard: 'vcard-temp',
  pubsub: 'http://jabber.org/protocol/pubsub',
  bookmarks: 'urn:xmpp:bookmarks:1',
  privateStorage: 'jabber:iq:private',
  legacyBookmarks: 'storage:bookmarks',
  client: 'jabber:client',
  correct: 'urn:xmpp:message-correct:0',
  retract: 'urn:xmpp:message-retract:1',
  retractLegacy: 'urn:xmpp:message-retract:0',
  fasten: 'urn:xmpp:fasten:0',
  moderate: 'urn:xmpp:message-moderate:1',
  moderateLegacy: 'urn:xmpp:message-moderate:0',
  sid: 'urn:xmpp:sid:0',
  mds: 'urn:xmpp:mds:displayed:0',
  oob: 'jabber:x:oob',
  sfs: 'urn:xmpp:sfs:0',
  fileMetadata: 'urn:xmpp:file:metadata:0',
  reference: 'urn:xmpp:reference:0',
  sims: 'urn:xmpp:sims:1',
  jingleFile: 'urn:xmpp:jingle:apps:file-transfer:5',
  reply: 'urn:xmpp:reply:0',
  reactions: 'urn:xmpp:reactions:0',
  fallback: 'urn:xmpp:fallback:0',
  muc: 'http://jabber.org/protocol/muc',
  mucUser: 'http://jabber.org/protocol/muc#user',
  mucAdmin: 'http://jabber.org/protocol/muc#admin',
  stanzas: 'urn:ietf:params:xml:ns:xmpp-stanzas',
  omemoLegacy: 'eu.siacs.conversations.axolotl',
  omemo: 'urn:xmpp:omemo:2',
  openpgp: 'urn:xmpp:openpgp:0',
  pgpLegacy: 'jabber:x:encrypted',
  receipts: 'urn:xmpp:receipts',
  markers: 'urn:xmpp:chat-markers:0',
  carbons: 'urn:xmpp:carbons:2',
  ping: 'urn:xmpp:ping',
  hints: 'urn:xmpp:hints',
  eme: 'urn:xmpp:eme:0',
} as const;

// ── JIDs ────────────────────────────────────────────────────────────────

/** The bare JID, lowercased in its local part and domain (the resource is dropped). */
export function bareJid(jid: string): string {
  return jid.split('/')[0].toLowerCase();
}

/** The resource of a full JID — a MUC occupant's nick — or null. */
export function resourceOf(jid: string): string | null {
  const slash = jid.indexOf('/');
  return slash === -1 ? null : jid.slice(slash + 1);
}

/**
 * The nick to join a room under when no bookmark names one: the account's local part.
 *
 * It must be derived the same way everywhere, because it is also what the archive's copy of our
 * own messages carries as the occupant resource — `isFromSelf` recognises a room echo by it, and
 * a nick that differed between the join and the mapping would make every message we sent into a
 * room look like a stranger's.
 */
export function defaultNick(jid: string): string {
  const bare = bareJid(jid);
  const at = bare.indexOf('@');
  return at === -1 ? bare : bare.slice(0, at);
}

/** The domain of a JID. */
export function domainOf(jid: string): string {
  const bare = bareJid(jid);
  const at = bare.indexOf('@');
  return at === -1 ? bare : bare.slice(at + 1);
}

// ── roster, bookmarks, disco ────────────────────────────────────────────

export interface RosterItem {
  jid: string;
  name: string | null;
  subscription: string;
}

/** The items of a roster result (`<query xmlns='jabber:iq:roster'>`). */
export function parseRoster(query: XmlElement | undefined): RosterItem[] {
  if (!query) return [];
  const items: RosterItem[] = [];
  for (const item of query.getChildren('item')) {
    const jid = item.attrs.jid;
    const subscription = item.attrs.subscription ?? 'none';
    if (!jid || subscription === 'remove') continue;
    items.push({ jid: bareJid(jid), name: item.attrs.name?.trim() || null, subscription });
  }
  return items;
}

export interface Bookmark {
  /** The room's bare JID. */
  jid: string;
  name: string | null;
  /** The user's nick in the room, when the bookmark names one. */
  nick: string | null;
  /** Joined on login: the rooms the user is "in". */
  autojoin: boolean;
}

const truthy = (value: string | undefined): boolean => value === 'true' || value === '1';

/** PEP Native Bookmarks (XEP-0402): `<pubsub><items node='urn:xmpp:bookmarks:1'>`. */
export function parseBookmarks(pubsub: XmlElement | undefined): Bookmark[] {
  const items = pubsub?.getChild('items');
  if (!items) return [];
  const bookmarks: Bookmark[] = [];
  for (const item of items.getChildren('item')) {
    const conference = item.getChild('conference', NS.bookmarks);
    if (!item.attrs.id || !conference) continue;
    bookmarks.push({
      jid: bareJid(item.attrs.id),
      name: conference.attrs.name?.trim() || null,
      nick: conference.getChildText('nick')?.trim() || null,
      autojoin: truthy(conference.attrs.autojoin),
    });
  }
  return bookmarks;
}

/** Legacy bookmarks in private XML storage (XEP-0048 / XEP-0049): `<storage xmlns='storage:bookmarks'>`. */
export function parseLegacyBookmarks(storage: XmlElement | undefined): Bookmark[] {
  if (!storage) return [];
  const bookmarks: Bookmark[] = [];
  for (const conference of storage.getChildren('conference')) {
    if (!conference.attrs.jid) continue;
    bookmarks.push({
      jid: bareJid(conference.attrs.jid),
      name: conference.attrs.name?.trim() || null,
      nick: conference.getChildText('nick')?.trim() || null,
      autojoin: truthy(conference.attrs.autojoin),
    });
  }
  return bookmarks;
}

/** The feature namespaces of a disco#info result. */
export function parseDiscoFeatures(query: XmlElement | undefined): Set<string> {
  const features = new Set<string>();
  for (const feature of query?.getChildren('feature') ?? []) {
    if (feature.attrs.var) features.add(feature.attrs.var);
  }
  return features;
}

export const vcardQuery = () => xml('vCard', { xmlns: NS.vcard });

/** The picture in a vCard-temp result (XEP-0054), or null when it carries none. */
export function parseVcardPhoto(vcard: XmlElement | undefined): { bytes: Uint8Array; mimeType: string | null } | null {
  const photo = vcard?.getChild('PHOTO');
  const encoded = photo?.getChildText('BINVAL')?.replace(/\s+/g, '');
  if (!encoded) return null;
  let binary: string;
  try {
    // Servers drop the padding now and then; atob wants it.
    binary = atob(encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '='));
  } catch {
    return null;
  }
  if (binary.length === 0) return null;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, mimeType: photo?.getChildText('TYPE')?.trim() || null };
}

export const rosterQuery = () => xml('query', { xmlns: NS.roster });
export const discoInfoQuery = () => xml('query', { xmlns: NS.discoInfo });

// ── rooms (XEP-0045) ────────────────────────────────────────────────────

/**
 * What a room's disco#info says about it.
 *
 * Only the facts the send path needs: that the address IS a room, and the two properties that
 * together decide whether it can be encrypted (ADR 0022 §4). Without `nonAnonymous` the room
 * never discloses who its occupants are, so there is nobody to encrypt to; without
 * `membersOnly` the set of people who can read along is open-ended and changes behind our back.
 */
export interface RoomInfo {
  /** The room's bare JID. */
  jid: string;
  name: string | null;
  /** Every occupant's real address is visible to every occupant (`muc_nonanonymous`). */
  nonAnonymous: boolean;
  /** Only members may enter (`muc_membersonly`). */
  membersOnly: boolean;
}

/**
 * The room behind a disco#info result, or null when the address is not a room.
 *
 * Null rather than a throw: asking is how the send path tells a room from a person, and "this is
 * a contact" is the ordinary answer, not a failure.
 */
export function parseRoomInfo(jid: string, query: XmlElement | undefined): RoomInfo | null {
  if (!query) return null;
  const identity = query.getChildren('identity').find((i) => i.attrs.category === 'conference');
  const features = parseDiscoFeatures(query);
  if (!identity && !features.has(NS.muc)) return null;
  return {
    jid: bareJid(jid),
    name: identity?.attrs.name?.trim() || null,
    nonAnonymous: features.has('muc_nonanonymous'),
    membersOnly: features.has('muc_membersonly'),
  };
}

/**
 * The join presence (XEP-0045 §7.2): available to `room/nick` with the MUC element that makes it
 * a join rather than directed presence.
 *
 * No history is asked for (`maxchars='0'`). What curlew shows comes from the room's archive
 * (MAM), and a replay would arrive as live stanzas the index never reads — on every reconnect.
 */
export function joinPresence(room: string, nick: string) {
  return xml(
    'presence',
    { to: `${bareJid(room)}/${nick}` },
    xml('x', { xmlns: NS.muc }, xml('history', { maxchars: '0' })),
  );
}

/** Leave the room (XEP-0045 §7.14). */
export function leavePresence(room: string, nick: string) {
  return xml('presence', { to: `${bareJid(room)}/${nick}`, type: 'unavailable' });
}

/** The RFC 6120 conditions a stanza error can carry; a fixed list, so no element walk is needed. */
const STANZA_CONDITIONS = [
  'bad-request',
  'conflict',
  'feature-not-implemented',
  'forbidden',
  'gone',
  'internal-server-error',
  'item-not-found',
  'jid-malformed',
  'not-acceptable',
  'not-allowed',
  'not-authorized',
  'policy-violation',
  'recipient-unavailable',
  'redirect',
  'registration-required',
  'remote-server-not-found',
  'remote-server-timeout',
  'resource-constraint',
  'service-unavailable',
  'subscription-required',
  'unexpected-request',
] as const;

/**
 * The condition of a stanza's `<error/>`, or null when it carries none. Never the error text,
 * which a server may fill with anything.
 */
export function errorCondition(stanza: XmlElement): string | null {
  const error = stanza.getChild('error');
  if (!error) return null;
  for (const condition of STANZA_CONDITIONS) {
    if (error.getChild(condition, NS.stanzas)) return condition;
  }
  return 'undefined-condition';
}

/** One occupant's presence in a room — what a join and a member fan-out read from it. */
export interface OccupantPresence {
  /** The room's bare JID. */
  room: string;
  /** The occupant's nick (the resource of the room JID they are present as). */
  nick: string;
  /** Their real bare JID, where the room discloses it (non-anonymous). */
  jid: string | null;
  /** The server marked this presence as ours (status 110): the join is complete. */
  self: boolean;
  /** The occupant left (`type='unavailable'`). */
  gone: boolean;
  /** The room refused us — the RFC 6120 condition, for a presence of `type='error'`. */
  error: string | null;
}

/** A presence from `room`, parsed; null for a presence from anywhere else. */
export function parseOccupantPresence(stanza: XmlElement, room: string): OccupantPresence | null {
  if (stanza.name !== 'presence' || !stanza.attrs.from) return null;
  const from = stanza.attrs.from;
  const bare = bareJid(room);
  if (bareJid(from) !== bare) return null;
  const nick = resourceOf(from);
  if (nick === null) return null;
  const x = stanza.getChild('x', NS.mucUser);
  const real = x?.getChild('item')?.attrs.jid;
  return {
    room: bare,
    nick,
    jid: real ? bareJid(real) : null,
    // 110 is the server saying "this one is you", and it is the only reliable way to know: a
    // room may hand out a different nick than the one asked for (conflict resolution).
    self: (x?.getChildren('status') ?? []).some((s) => s.attrs.code === '110'),
    gone: stanza.attrs.type === 'unavailable',
    error: stanza.attrs.type === 'error' ? (errorCondition(stanza) ?? 'undefined-condition') : null,
  };
}

/** `<query xmlns='…muc#admin'><item affiliation='…'/>` — ask a room for one affiliation list. */
export const affiliationQuery = (affiliation: string) =>
  xml('query', { xmlns: NS.mucAdmin }, xml('item', { affiliation }));

/** The real bare JIDs an affiliation list names (XEP-0045 §9.5). */
export function parseAffiliationList(query: XmlElement | undefined): string[] {
  const jids = (query?.getChildren('item') ?? []).flatMap((item) =>
    item.attrs.jid ? [bareJid(item.attrs.jid)] : [],
  );
  return [...new Set(jids)];
}
export const bookmarksQuery = () => xml('pubsub', { xmlns: NS.pubsub }, xml('items', { node: NS.bookmarks }));
export const legacyBookmarksQuery = () =>
  xml('query', { xmlns: NS.privateStorage }, xml('storage', { xmlns: NS.legacyBookmarks }));

// ── MAM ─────────────────────────────────────────────────────────────────

export interface MamRequest {
  queryId: string;
  /** Only the conversation with this JID (the user's own archive). */
  with?: string;
  /** Only entries at or after this time (ISO 8601). */
  start?: string;
  /** RSM: the page after this archive id (walking forward). */
  after?: string;
  /** RSM: the page before this archive id; the empty string asks for the LAST page. */
  before?: string;
  max: number;
}

function field(name: string, value: string) {
  return xml('field', { var: name }, xml('value', {}, value));
}

/** `<query xmlns='urn:xmpp:mam:2'>` with its data form and result set (XEP-0313, XEP-0059). */
export function mamQuery(request: MamRequest) {
  const fields = [
    xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, NS.mam)),
    ...(request.with ? [field('with', request.with)] : []),
    ...(request.start ? [field('start', request.start)] : []),
  ];
  const set = xml(
    'set',
    { xmlns: NS.rsm },
    xml('max', {}, String(request.max)),
    ...(request.after !== undefined ? [xml('after', {}, request.after)] : []),
    ...(request.before !== undefined ? [xml('before', {}, request.before)] : []),
  );
  return xml(
    'query',
    { xmlns: NS.mam, queryid: request.queryId },
    xml('x', { xmlns: NS.data, type: 'submit' }, ...fields),
    set,
  );
}

export interface MamFin {
  /** The server says this page is the last one in the direction asked. */
  complete: boolean;
  first: string | null;
  last: string | null;
}

/** The `<fin/>` that ends a MAM query. */
export function parseFin(fin: XmlElement | undefined): MamFin {
  const set = fin?.getChild('set', NS.rsm);
  return {
    complete: truthy(fin?.attrs.complete),
    first: set?.getChildText('first') ?? null,
    last: set?.getChildText('last') ?? null,
  };
}

/** One file's metadata as the sender declared it; `url` is the source it names, when it names one. */
export interface FileMeta {
  url: string | null;
  mimeType: string | null;
  size: number | null;
  width: number | null;
  height: number | null;
  durationMs: number | null;
}

function positive(text: string | null | undefined): number | null {
  const n = Number(text?.trim());
  return text && Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function metaOf(file: XmlElement | undefined, url: string | null): FileMeta | null {
  if (!file) return null;
  const meta: FileMeta = {
    url,
    mimeType: file.getChildText('media-type')?.trim() || null,
    size: positive(file.getChildText('size')),
    width: positive(file.getChildText('width')),
    height: positive(file.getChildText('height')),
    durationMs: positive(file.getChildText('length')),
  };
  return meta.mimeType || meta.size || meta.width || meta.height || meta.durationMs ? meta : null;
}

/** XEP-0447 file-sharing and the older SIMS references of a message. */
export function fileMetaOf(message: XmlElement): FileMeta[] {
  const out: FileMeta[] = [];
  for (const sharing of message.getChildren('file-sharing', NS.sfs)) {
    const url = sharing.getChild('sources')?.getChildren('url-data')[0]?.attrs.target ?? null;
    const meta = metaOf(sharing.getChild('file', NS.fileMetadata), url);
    if (meta) out.push(meta);
  }
  for (const reference of message.getChildren('reference', NS.reference)) {
    const sims = reference.getChild('media-sharing', NS.sims);
    if (!sims) continue;
    const url = sims.getChild('sources')?.getChildren('reference')[0]?.attrs.uri ?? null;
    const meta = metaOf(sims.getChild('file', NS.jingleFile), url);
    if (meta) out.push(meta);
  }
  return out;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** A XEP-0372 mention reference: the person's JID and where the name is in the (stripped) body, UTF-16. */
export interface MentionRef {
  start: number;
  end: number;
  jid: string;
}

/**
 * The XEP-0372 `type='mention'` references of a message. `begin`/`end` count Unicode code points
 * of the ORIGINAL body; they are moved past a removed reply fallback and converted to UTF-16 of
 * `stripped`, the body that is stored. A reference that touches removed text is dropped.
 */
export function mentionRefsOf(message: XmlElement, stripped: string | null): MentionRef[] {
  const original = message.getChildText('body');
  if (original === null || stripped === null) return [];
  const removed = new Set<number>();
  for (const f of message.getChildren('fallback', NS.fallback).filter((x) => x.attrs.for === NS.reply)) {
    for (const b of f.getChildren('body')) {
      const start = Number(b.attrs.start);
      const end = Number(b.attrs.end);
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) continue;
      for (let i = start; i < end; i++) removed.add(i);
    }
  }
  const chars = Array.from(original);
  // `stripReplyFallback` also drops one leading newline after the cut.
  const kept: number[] = [];
  chars.forEach((_, i) => {
    if (!removed.has(i)) kept.push(i);
  });
  const lead = removed.size > 0 && chars[kept[0]] === '\n' ? 1 : 0;
  const newIndex = new Map<number, number>();
  kept.slice(lead).forEach((orig, n) => newIndex.set(orig, n));
  const out: MentionRef[] = [];
  for (const ref of message.getChildren('reference', NS.reference)) {
    if (ref.attrs.type !== 'mention') continue;
    const uri = String(ref.attrs.uri ?? '');
    const begin = Number(ref.attrs.begin);
    const end = Number(ref.attrs.end);
    if (!uri.startsWith('xmpp:') || !Number.isInteger(begin) || !Number.isInteger(end) || begin < 0 || end <= begin || end > chars.length) continue;
    const from = newIndex.get(begin);
    const last = newIndex.get(end - 1);
    if (from === undefined || last === undefined || last - from !== end - 1 - begin) continue;
    const jid = uri.slice(5).split('?')[0];
    if (!jid) continue;
    out.push({ start: codePointToUtf16(stripped, from), end: codePointToUtf16(stripped, last + 1), jid: safeDecode(jid) });
  }
  return out;
}

/** One archived stanza, reduced to what the index needs. */
export interface ArchivedEntry {
  /** XEP-0372 mentions in `body`; absent when there are none. */
  mentions?: MentionRef[];
  /** The archive's id for it — for a MUC archive also the room's stanza-id. */
  archiveId: string;
  /** Archive time in ms since the epoch, or null when the result carried no delay stamp. */
  stampMs: number | null;
  from: string | null;
  to: string | null;
  type: string | null;
  /** The sender's own stanza id and origin-id (XEP-0359): what 1:1 corrections reference. */
  id: string | null;
  originId: string | null;
  body: string | null;
  /** XEP-0308: the id of the message this one corrects. */
  replaceId: string | null;
  /** XEP-0424 / XEP-0425: the message this one retracts, and whether a moderator did. */
  retract: { id: string; moderated: boolean } | null;
  /** The archive holds only a tombstone where a retracted message was. */
  tombstone: boolean;
  /** Out-of-band URLs (XEP-0066) — what HTTP upload attachments are. */
  attachmentUrls: string[];
  /** What the stanza says about its files (XEP-0447 / XEP-0446, XEP-0385 SIMS); absent when it says nothing. */
  fileMeta?: FileMeta[];
  /** XEP-0461: the id of the message this one replies to. */
  replyToId: string | null;
  /** XEP-0444: the message reacted to and the person's whole set of emoji for it (may be empty). */
  reactions: { id: string; emojis: string[] } | null;
  /** OMEMO / OpenPGP payload: the body is only the sender's fallback text. */
  encrypted: boolean;
  /**
   * The `<encrypted>` element where the message carries OMEMO, so the decrypt pass can reach it
   * without parsing the stanza a second time. Null for OpenPGP, which curlew does not read —
   * which is why {@link ArchivedEntry.encrypted} stays the broader flag of the two.
   *
   * Only the namespace is read here. The grammar inside differs per version and belongs to
   * `omemo-stanza.ts`, which cannot be imported from this module without a cycle.
   */
  omemo: { version: 'legacy' | 'v2'; element: XmlElement } | null;
  /** A MUC occupant's real JID, where the room discloses it. */
  occupantJid: string | null;
  /**
   * A line curlew put into the stream itself, which no stanza carried — today only the OMEMO
   * identity-change notice (ADR 0006 §6).
   *
   * Optional because every entry that comes off the wire is one that nobody synthesised, and
   * only `omemo-archive.ts` ever sets it. `buildPage` passes it on as `ChatMessage.notice`.
   */
  notice?: boolean;
}

/**
 * The body without the quote a reply carries as fallback (XEP-0428 for XEP-0461): the range(s)
 * `<fallback for='urn:xmpp:reply:0'><body start end/></fallback>` marks, in Unicode code points.
 * Without such an element the body is returned as it came.
 */
export function stripReplyFallback(message: XmlElement, body: string | null): string | null {
  if (body === null) return null;
  const ranges = message
    .getChildren('fallback', NS.fallback)
    .filter((f) => f.attrs.for === NS.reply)
    .flatMap((f) => f.getChildren('body'))
    .map((b) => [Number(b.attrs.start), Number(b.attrs.end)] as const)
    .filter(([start, end]) => Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end > start);
  if (ranges.length === 0) return body;
  const chars = Array.from(body);
  const kept = chars.filter((_, i) => !ranges.some(([start, end]) => i >= start && i < end));
  return kept.join('').replace(/^\n/, '');
}

/**
 * A leading `> ` quote block (what clients send as reply fallback, with or without the XEP-0461
 * element): the quoted text without the markers, and the rest of the body. Null when the body
 * does not start with a quote or nothing follows it.
 */
export function leadingQuote(body: string | null): { quoted: string; rest: string } | null {
  if (body === null || !body.startsWith('>')) return null;
  const lines = body.split('\n');
  let n = 0;
  while (n < lines.length && lines[n].startsWith('>')) n++;
  const rest = lines.slice(n).join('\n');
  if (rest.trim() === '') return null;
  const quoted = lines
    .slice(0, n)
    .map((l) => l.replace(/^> ?/, ''))
    .join('\n');
  return { quoted, rest };
}

function reactionsOf(message: XmlElement): ArchivedEntry['reactions'] {
  const element = message.getChild('reactions', NS.reactions);
  if (!element?.attrs.id) return null;
  const emojis = element
    .getChildren('reaction')
    .map((r) => r.text().trim())
    .filter((e) => e.length > 0);
  return { id: element.attrs.id, emojis: [...new Set(emojis)] };
}

function retractOf(message: XmlElement): ArchivedEntry['retract'] {
  const retract = message.getChild('retract', NS.retract);
  if (retract?.attrs.id) {
    return { id: retract.attrs.id, moderated: retract.getChild('moderated', NS.moderate) !== undefined };
  }
  // The pre-2023 form: <apply-to xmlns='urn:xmpp:fasten:0' id='…'> with a retract or a
  // moderation inside.
  const applyTo = message.getChild('apply-to', NS.fasten);
  if (applyTo?.attrs.id) {
    if (applyTo.getChild('retract', NS.retractLegacy)) return { id: applyTo.attrs.id, moderated: false };
    const moderated = applyTo.getChild('moderated', NS.moderateLegacy);
    if (moderated?.getChild('retract', NS.retractLegacy)) return { id: applyTo.attrs.id, moderated: true };
  }
  return null;
}

function isTombstone(message: XmlElement): boolean {
  if (message.getChild('retracted', NS.retract)) return true;
  return (
    message.getChild('moderated', NS.moderateLegacy)?.getChild('retracted', NS.retractLegacy) !== undefined
  );
}

function stampOf(forwarded: XmlElement): number | null {
  const stamp = forwarded.getChild('delay', NS.delay)?.attrs.stamp;
  if (!stamp) return null;
  const ms = Date.parse(stamp);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * One `<message><result xmlns='urn:xmpp:mam:2' queryid='…' id='…'>` of the query `queryId`, or
 * null for any other stanza. `archive` is who must have sent it — the room for a MUC archive,
 * the user's own bare JID (or no `from`) for theirs — so a stranger cannot inject results.
 */
export function parseMamResult(
  stanza: XmlElement,
  queryId: string,
  archive: { jid: string; own: boolean },
): ArchivedEntry | null {
  if (stanza.name !== 'message') return null;
  const result = stanza.getChild('result', NS.mam);
  if (!result || result.attrs.queryid !== queryId || !result.attrs.id) return null;
  const sender = stanza.attrs.from ? bareJid(stanza.attrs.from) : null;
  if (archive.own ? sender !== null && sender !== archive.jid : sender !== archive.jid) return null;
  const forwarded = result.getChild('forwarded', NS.forward);
  const message = forwarded?.getChild('message', NS.client) ?? forwarded?.getChild('message');
  if (!forwarded || !message) return null;

  const oob = message.getChildren('x', NS.oob).flatMap((x) => {
    const url = x.getChildText('url')?.trim();
    return url ? [url] : [];
  });
  const occupant = message.getChild('x', NS.mucUser)?.getChild('item')?.attrs.jid;
  const omemo = omemoOf(message);
  const fileMeta = fileMetaOf(message);
  const body = stripReplyFallback(message, message.getChildText('body'));
  const mentionRefs = mentionRefsOf(message, body);
  return {
    archiveId: result.attrs.id,
    stampMs: stampOf(forwarded),
    from: message.attrs.from ?? null,
    to: message.attrs.to ?? null,
    type: message.attrs.type ?? null,
    id: message.attrs.id ?? null,
    originId: message.getChild('origin-id', NS.sid)?.attrs.id ?? null,
    body,
    ...(mentionRefs.length > 0 ? { mentions: mentionRefs } : {}),
    replaceId: message.getChild('replace', NS.correct)?.attrs.id ?? null,
    retract: retractOf(message),
    tombstone: isTombstone(message),
    attachmentUrls: oob,
    ...(fileMeta.length > 0 ? { fileMeta } : {}),
    replyToId: message.getChild('reply', NS.reply)?.attrs.id ?? null,
    reactions: reactionsOf(message),
    encrypted:
      omemo !== null ||
      message.getChild('openpgp', NS.openpgp) !== undefined ||
      message.getChild('x', NS.pgpLegacy) !== undefined,
    omemo,
    occupantJid: occupant ? bareJid(occupant) : null,
  };
}

/** The message's `<encrypted>` element and which OMEMO version it is in, or null for neither. */
function omemoOf(message: XmlElement): ArchivedEntry['omemo'] {
  const legacy = message.getChild('encrypted', NS.omemoLegacy);
  if (legacy) return { version: 'legacy', element: legacy };
  const v2 = message.getChild('encrypted', NS.omemo);
  return v2 ? { version: 'v2', element: v2 } : null;
}

// ── sending and following (only a handle opened with a grant uses these) ────────────

export interface ChatMessageSpec {
  /** The recipient's bare JID. */
  to: string;
  /** The stanza id, which is also the origin-id (XEP-0359): what MAM's echo is matched by. */
  id: string;
  body: string;
  /** An https URL to attach as an out-of-band reference (XEP-0066): clients show it inline. */
  oobUrl?: string;
  /** The message this one answers (XEP-0461). */
  reply?: ReplyRef;
  /** `to` is a MUC room, so the stanza is a `groupchat` (XEP-0045 §7.4) and not a `chat`. */
  group?: boolean;
}

/**
 * XEP-0461: the id the answered message was sent with, and the JID of its author.
 *
 * `author` is null when there is no address to name: in a room the XEP wants the OCCUPANT JID of
 * the person being answered, and a reply built from an index row knows the message's id but not
 * which nick wrote it. The attribute is then left out — it is a SHOULD, and every client that
 * renders replies resolves them by id — rather than filled with the room's own address, which
 * would claim the room said it.
 */
export interface ReplyRef {
  id: string;
  author: string | null;
}

/**
 * The `<reply/>` element. It stays outside an OMEMO payload (the peer's client reads it before it
 * decrypts), so the server sees that a reply happened and to which id — never what was said.
 */
export function replyElement(reply: ReplyRef) {
  return xml('reply', {
    xmlns: NS.reply,
    ...(reply.author === null ? {} : { to: reply.author }),
    id: reply.id,
  });
}

/**
 * What every 1:1 chat message carries besides its content: `origin-id` (XEP-0359) so the
 * archive's copy can be matched to it, a receipt request (XEP-0184), `markable` (XEP-0333) so
 * the peer's client may answer with markers, and a `store` hint (XEP-0334) so the server
 * archives it.
 *
 * Shared with the OMEMO builder in `omemo-stanza.ts`: an encrypted message is the same message
 * with the text replaced, and an envelope that drifted between the two would show up as our own
 * sent messages going missing from the archive on one path only.
 */
export function chatEnvelope(id: string, group = false) {
  // A room hands the message to every occupant. A receipt request (XEP-0184) and `markable`
  // (XEP-0333) would therefore ask each of them to answer — one stanza per occupant, for a
  // message whose arrival the room's own reflection already proves. Both are 1:1 mechanisms;
  // the origin-id and the `store` hint are what a room message needs, and the archive's copy is
  // still matched to the send by the origin-id (ADR 0021 §2).
  if (group) return [xml('origin-id', { xmlns: NS.sid, id }), xml('store', { xmlns: NS.hints })];
  return [
    xml('origin-id', { xmlns: NS.sid, id }),
    xml('request', { xmlns: NS.receipts }),
    xml('markable', { xmlns: NS.markers }),
    xml('store', { xmlns: NS.hints }),
  ];
}

/**
 * A 1:1 chat message in plain text, with the envelope above. Not encrypted — the OMEMO one is
 * `encryptedChatMessage` in `omemo-stanza.ts`, and the policy that decides between them is
 * `omemo-send.ts`. With `oobUrl` the message also carries
 * `<x xmlns='jabber:x:oob'><url>…</url></x>`; the caller makes the body that same URL, which is
 * how Conversations, Gajim and Monocles decide to render the file inline instead of as text.
 */
export function chatMessage(spec: ChatMessageSpec) {
  return xml(
    'message',
    { type: messageType(spec.group), to: spec.to, id: spec.id },
    xml('body', {}, spec.body),
    ...(spec.oobUrl ? [xml('x', { xmlns: NS.oob }, xml('url', {}, spec.oobUrl))] : []),
    ...(spec.reply ? [replyElement(spec.reply)] : []),
    ...chatEnvelope(spec.id, spec.group),
  );
}

/**
 * The `type` of an outgoing message: `groupchat` for a room, `chat` for a person.
 *
 * One function rather than the ternary in five builders, because the two types are not
 * interchangeable at the server: a `chat` to a room JID is delivered to one occupant as a private
 * message (or bounced), and a `groupchat` to a person is an error. Getting it wrong is silent —
 * the send succeeds and nobody in the room sees the message.
 */
export function messageType(group?: boolean): 'chat' | 'groupchat' {
  return group === true ? 'groupchat' : 'chat';
}

/**
 * XEP-0444: the person's whole set of emoji for the message `target`, replacing any earlier set;
 * an empty set takes them all back. The `store` hint makes the server archive it, so the
 * person's other clients and the next sync see it.
 */
export function reactionMessage(spec: {
  to: string;
  id: string;
  target: string;
  emojis: readonly string[];
  group?: boolean;
}) {
  return xml(
    'message',
    { type: messageType(spec.group), to: spec.to, id: spec.id },
    xml(
      'reactions',
      { xmlns: NS.reactions, id: spec.target },
      ...spec.emojis.map((emoji) => xml('reaction', {}, emoji)),
    ),
    xml('store', { xmlns: NS.hints }),
  );
}

/**
 * XEP-0308: a correction of the person's own message `target` (the id its sender gave it, i.e.
 * its origin id) with the new body. A message of its own, so it carries the same envelope as any
 * chat message and comes back through the archive like one.
 */
export function correctionMessage(spec: {
  to: string;
  id: string;
  target: string;
  body: string;
  group?: boolean;
}) {
  return xml(
    'message',
    { type: messageType(spec.group), to: spec.to, id: spec.id },
    xml('body', {}, spec.body),
    xml('replace', { xmlns: NS.correct, id: spec.target }),
    ...chatEnvelope(spec.id, spec.group),
  );
}

/**
 * XEP-0424: the person takes back their own message `target` (its origin id) for everyone. The
 * fallback body is for a client that does not know retraction; it goes over the wire as written,
 * so it is English and never translated.
 */
export const RETRACT_FALLBACK = 'This person attempted to retract a previous message, but it is unsupported by your client.';

export function retractionMessage(spec: { to: string; id: string; target: string; group?: boolean }) {
  return xml(
    'message',
    { type: messageType(spec.group), to: spec.to, id: spec.id },
    xml('retract', { xmlns: NS.retract, id: spec.target }),
    xml('fallback', { xmlns: NS.fallback, for: NS.retract }),
    xml('body', {}, RETRACT_FALLBACK),
    xml('store', { xmlns: NS.hints }),
  );
}

/**
 * Mark Displayed Synchronization (XEP-0490): the person's own PEP item for one chat, keyed by the
 * chat's bare JID, naming the newest archived message they read. Only the account's own devices
 * can read the node (whitelist), so the peer learns nothing. `options` asks for the node
 * configuration the XEP wants; a server that rejects it gets the plain publish.
 */
export function mdsPublish(spec: { chat: string; stanzaId: string; by: string; options: boolean }) {
  return xml(
    'iq',
    { type: 'set' },
    xml(
      'pubsub',
      { xmlns: NS.pubsub },
      xml(
        'publish',
        { node: NS.mds },
        xml(
          'item',
          { id: spec.chat },
          xml('displayed', { xmlns: NS.mds }, xml('stanza-id', { xmlns: NS.sid, id: spec.stanzaId, by: spec.by })),
        ),
      ),
      spec.options
        ? xml(
            'publish-options',
            {},
            xml(
              'x',
              { xmlns: NS.data, type: 'submit' },
              xml('field', { var: 'FORM_TYPE', type: 'hidden' }, xml('value', {}, 'http://jabber.org/protocol/pubsub#publish-options')),
              xml('field', { var: 'pubsub#persist_items' }, xml('value', {}, 'true')),
              xml('field', { var: 'pubsub#max_items' }, xml('value', {}, 'max')),
              xml('field', { var: 'pubsub#send_last_published_item' }, xml('value', {}, 'never')),
              xml('field', { var: 'pubsub#access_model' }, xml('value', {}, 'whitelist')),
            ),
          )
        : null,
    ),
  );
}

/** Message Carbons (XEP-0280): copies of the account's other clients' traffic, to this session. */
export const carbonsEnable = () => xml('enable', { xmlns: NS.carbons });

/**
 * The follow session's presence: available (no `type`, so carbons and live delivery work), `show=away`
 * because the person is not at this device when only the daemon runs, priority -1 so other clients
 * keep their messages, and no status text.
 */
export const followPresence = () =>
  xml('presence', {}, xml('show', {}, 'away'), xml('priority', {}, '-1'));

/**
 * Does this stanza say "something new may be in the archive"? A message with content, plain or
 * in a carbon. It is only ever a wake-up: what is stored comes from the archive (MAM), never from
 * the stanza, so a forged one costs one rate-limited archive query and nothing else.
 */
export function isArrivalHint(stanza: XmlElement): boolean {
  if (stanza.name !== 'message' || stanza.attrs.type === 'error') return false;
  if (stanza.getChild('result', NS.mam)) return false;
  if (stanza.getChild('received', NS.carbons) || stanza.getChild('sent', NS.carbons)) return true;
  return (
    stanza.getChild('body') !== undefined ||
    stanza.getChild('encrypted', NS.omemoLegacy) !== undefined ||
    stanza.getChild('encrypted', NS.omemo) !== undefined
  );
}
