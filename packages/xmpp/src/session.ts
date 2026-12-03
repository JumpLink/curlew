/**
 * One connected XMPP account as a `ChatSession` — the chat driver the sync engine calls.
 *
 * Chats are the roster's contacts (direct) and the bookmarked rooms the user joins (autojoin).
 * History comes only from the server archive (MAM): the user's own archive for direct chats,
 * each room's archive for rooms. Works on `XmppApi` only, so a fake with synthetic stanzas
 * drives it in the unit tests exactly as xmpp.js does in production.
 */

import { type ChatHistoryPage, type ChatInfo, type ChatSession, XMPP_PEER_FEATURES } from '@curlew/protocol';
import { type MamPage, type MamQuery, type XmppApi, XmppQueryError } from './api.ts';
import {
  buildPage,
  type ChatContext,
  decodeCursor,
  toChatInfo,
  hasUnnamedQuote,
  unresolvedReferences,
  windowEntries,
} from './map.ts';
import { type ArchivedEntry, bareJid, defaultNick } from './stanza.ts';

/** Older entries fetched to resolve a correction or retraction of a message outside the page. */
export const LOOKBACK = 100;

/** How far before the stored stamp a resume by time starts. */
export const RESUME_MARGIN_MS = 2_000;

/** Newest archive entries read to find chats with people who are not on the roster. */
const DISCOVERY_ENTRIES = 100;

/** Archive queries in flight at once while listing (one per chat, for its newest entry). */
const PROBE_CONCURRENCY = 8;

interface ChatState extends ChatContext {
  /** False for a room whose archive refused us or does not exist: listed, never fetched. */
  archived: boolean;
}

async function pool<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

const empty = (afterSeq: number | null): ChatHistoryPage => ({
  messages: [],
  highestSeq: null,
  lowestSeq: null,
  exhausted: true,
  reachedStart: afterSeq === null,
  highestCursor: null,
  edits: [],
  retracted: [],
});

/**
 * Replace each entry's ciphertext with its plaintext before the page is built.
 *
 * Injected rather than built here, because decrypting needs the account's secret file and a
 * grant, and neither belongs to a class whose whole job is turning MAM into pages. Without one
 * — no grant, or a backend that has no encryption — the session behaves exactly as it always
 * did. See `omemo-archive.ts`.
 */
export type DecryptEntries = (
  entries: readonly ArchivedEntry[],
  /** True for entries the ratchet has already passed: answer from the journal or not at all. */
  journalOnly: boolean,
) => Promise<ArchivedEntry[]>;

export class XmppChatSession implements ChatSession {
  private readonly api: XmppApi;
  private readonly decrypt: DecryptEntries | undefined;
  private readonly chats = new Map<string, ChatState>();

  constructor(api: XmppApi, decrypt?: DecryptEntries) {
    this.api = api;
    this.decrypt = decrypt;
  }

  private query(chat: ChatState, rest: Omit<MamQuery, 'archive' | 'with'>): Promise<MamPage> {
    return this.api.mam(
      chat.kind === 'group'
        ? { archive: chat.chatJid, ...rest }
        : { archive: null, with: chat.chatJid, ...rest },
    );
  }

  async listChats(): Promise<ChatInfo[]> {
    const self = this.api.jid;
    const [roster, bookmarks] = await Promise.all([this.api.roster(), this.api.bookmarks()]);
    const states: ChatState[] = [];
    const seen = new Set<string>();
    for (const room of bookmarks) {
      if (!room.autojoin || seen.has(room.jid)) continue;
      seen.add(room.jid);
      states.push({
        kind: 'group',
        chatJid: room.jid,
        selfJid: self,
        // A bookmark without a nick is joined under `defaultNick` (ADR 0022 §5), so that is also
        // the occupant resource the room's reflection of our own messages carries. Falling back to
        // null here instead would leave `isFromSelf` with nothing to compare in a semi-anonymous
        // room, and every message we sent into it would look like a stranger's.
        selfNick: room.nick ?? defaultNick(self),
        name: room.name,
        archived: true,
      });
    }
    for (const contact of roster) {
      // A roster entry without a local part is a server or gateway, not a person to chat with.
      if (contact.jid === self || seen.has(contact.jid) || !contact.jid.includes('@')) continue;
      seen.add(contact.jid);
      states.push({
        kind: 'direct',
        chatJid: contact.jid,
        selfJid: self,
        selfNick: null,
        name: contact.name,
        archived: true,
      });
    }

    // People the user chats with who are not on the roster: a first message to a new address
    // (or from one) leaves only an archive entry. One bounded read of the newest entries; a
    // server that refuses it simply lists the roster.
    const rooms = new Set(bookmarks.map((room) => room.jid));
    for (const jid of await this.discover(self)) {
      if (seen.has(jid) || rooms.has(jid)) continue;
      seen.add(jid);
      states.push({
        kind: 'direct',
        chatJid: jid,
        selfJid: self,
        selfNick: null,
        name: null,
        archived: true,
      });
    }

    const newest = await pool(states, PROBE_CONCURRENCY, async (chat): Promise<ArchivedEntry | null> => {
      try {
        const page = await this.query(chat, { before: '', max: 1 });
        return page.entries.at(-1) ?? null;
      } catch (err) {
        // A room may keep no archive, or keep it for occupants only: list it, fetch nothing.
        // The user's own archive failing is not that — it fails the account.
        if (chat.kind === 'group' && err instanceof XmppQueryError) {
          chat.archived = false;
          return null;
        }
        throw err;
      }
    });

    // What the peer of a direct chat advertises decides which message XEPs are offered there.
    // No answer is no entry: unknown, which the window reads as "offer nothing".
    const peers = await pool(states, PROBE_CONCURRENCY, async (chat): Promise<string[] | undefined> => {
      if (chat.kind !== 'direct') return undefined;
      try {
        const advertised = await this.api.features(chat.chatJid);
        return XMPP_PEER_FEATURES.filter((ns) => advertised.has(ns));
      } catch {
        return undefined;
      }
    });

    this.chats.clear();
    for (const chat of states) this.chats.set(chat.chatJid, chat);
    // Most recently active first, like every other chat list.
    return states
      .map((chat, i) => {
        const info = toChatInfo(chat, newest[i]);
        const peerFeatures = peers[i];
        if (peerFeatures) info.peerFeatures = peerFeatures;
        return { info, at: newest[i]?.stampMs ?? -1 };
      })
      .sort((a, b) => b.at - a.at)
      .map((c) => c.info);
  }

  private async discover(self: string): Promise<string[]> {
    try {
      const page = await this.api.mam({ archive: null, before: '', max: DISCOVERY_ENTRIES });
      const peers = new Set<string>();
      for (const e of page.entries) {
        if (e.type !== 'chat' || !e.from || !e.to) continue;
        const peer = bareJid(e.from) === self ? bareJid(e.to) : bareJid(e.from);
        if (peer !== self && peer.includes('@')) peers.add(peer);
      }
      return [...peers];
    } catch {
      return [];
    }
  }

  async fetchHistory(
    chatRemoteId: string,
    afterSeq: number | null,
    limit: number,
    afterCursor?: string | null,
  ): Promise<ChatHistoryPage> {
    const chat = this.chats.get(chatRemoteId);
    if (!chat) throw new Error(`unknown XMPP chat ${chatRemoteId} — list the chats first`);
    if (!chat.archived) return empty(afterSeq);

    let entries: ArchivedEntry[];
    let exhausted: boolean;
    let reachedStart = false;
    if (afterSeq === null) {
      // The newest `limit` entries — the last page, which MAM returns oldest first — plus one
      // older entry that shows where the window may start (see `windowEntries`).
      const page = await this.query(chat, { before: '', max: limit + 1 });
      ({ entries, reachedStart } = windowEntries(page.entries, limit, page.complete));
      exhausted = true;
    } else {
      const page = await this.forward(chat, afterSeq, limit, afterCursor ?? null);
      entries = page.entries;
      exhausted = page.complete;
    }

    const context: ChatContext = chat;
    let lookback: ArchivedEntry[] = [];
    if (
      entries.length > 0 &&
      (unresolvedReferences(context, entries).length > 0 || entries.some((e) => hasUnnamedQuote(context, e)))
    ) {
      // A correction or retraction of something older than the page: one bounded look back.
      // What is not found there stays as it was stored.
      const older = await this.query(chat, { before: entries[0].archiveId, max: LOOKBACK });
      lookback = older.entries;
    }
    if (this.decrypt) {
      // Archive order, and the page before the lookback: a key exchange in the page may be what
      // lets a later entry of it be read, and the lookback is only there to resolve references.
      entries = await this.decrypt(entries, false);
      if (lookback.length > 0) lookback = await this.decrypt(lookback, true);
    }
    return buildPage(context, entries, { afterSeq, exhausted, reachedStart }, lookback);
  }

  /**
   * The page after the stored archive id. An archive that no longer knows the id (expired or
   * purged: `item-not-found`) resumes by time from the stamp stored with it (`decodeCursor`).
   */
  private async forward(
    chat: ChatState,
    afterSeq: number,
    limit: number,
    afterCursor: string | null,
  ): Promise<MamPage> {
    const cursor = afterCursor ? decodeCursor(afterCursor) : null;
    if (cursor) {
      try {
        return await this.query(chat, { after: cursor.archiveId, max: limit });
      } catch (err) {
        if (!(err instanceof XmppQueryError) || err.condition !== 'item-not-found') throw err;
      }
    }
    // From the last entry's REAL stamp, never the seq (which runs ahead of it), minus a margin
    // for servers that stamp coarser than they order. What comes back twice is the same row
    // (keyed by archive id); what the stored id itself still names is cut off.
    const from = (cursor?.stampMs ?? afterSeq) - RESUME_MARGIN_MS;
    const page = await this.query(chat, { start: new Date(from).toISOString(), max: limit });
    const at = cursor ? page.entries.findIndex((e) => e.archiveId === cursor.archiveId) : -1;
    return at === -1 ? page : { ...page, entries: page.entries.slice(at + 1) };
  }

  async close(): Promise<void> {
    await this.api.close();
  }
}
