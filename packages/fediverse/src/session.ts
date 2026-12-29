/**
 * One connected Fediverse account as a `ChatSession` — the chat driver the sync engine calls.
 *
 * Works on `FediverseApi` only, so the unit tests drive it with a fake server.
 *
 * New messages are found through the conversations. Three kinds of change are not visible there, and
 * `revisions` reads them from the notifications, which are listed in the order they arrived: a message
 * another server delivered late, with a date older than what is stored; an edit; a favourite.
 *
 * Most edits are not announced at all. The conversations carry the newest status of every chain in full,
 * so an edit of one of those is found without another request. An edit further up a chain is found when
 * the chain is read again, that is with its next message.
 */

import type {
  ChatEdit,
  ChatHistoryPage,
  ChatInfo,
  ChatReaction,
  ChatRevision,
  ChatSession,
} from '@curlew/protocol';
import type { ApiStatus, FediverseApi } from './api.ts';
import { handleOf } from './handle.ts';
import { chatOf, FAVOURITE, type Self, seqOf, toMessage, toPeer, toReactions } from './map.ts';
import type { StateStore, SyncState } from './state.ts';
import { type Chat, groupChats, ThreadReader } from './threads.ts';

/** Pages of notifications one run reads; the rest waits for the next run. */
const MAX_NOTIFICATION_PAGES = 10;

/** Older messages of a chain that had to be read anyway: their edits and favourites come along. */
const REFRESHED = 50;

/** Statuses one run asks about by id, to learn whether they were deleted. One request each. */
export const PROBE_PER_RUN = 40;

/** What a connection that stays open knows beyond one run. */
export interface Remembered {
  /** Statuses the server said were deleted. The next `revisions` takes them out. */
  deleted: Set<string>;
  /** The newest status of every conversation in the last run, by the conversation's id. */
  newest: Map<string, { chatId: string; last: ApiStatus }>;
}

export class FediverseChatSession implements ChatSession {
  readonly rewindable = true;
  private readonly api: FediverseApi;
  private readonly self: Self;
  private readonly store: StateStore;
  private readonly state: SyncState;
  private readonly onClose: () => void;
  private readonly remembered: Remembered;
  private readonly threads: ThreadReader;
  private chats = new Map<string, Chat>();
  private probes = PROBE_PER_RUN;
  private changed = false;

  constructor(
    api: FediverseApi,
    self: Self,
    store: StateStore,
    onClose: () => void = () => {},
    remembered: Remembered = { deleted: new Set(), newest: new Map() },
  ) {
    this.api = api;
    this.self = self;
    this.store = store;
    this.state = store.load();
    this.onClose = onClose;
    this.remembered = remembered;
    this.threads = new ThreadReader(api, self);
  }

  async listChats(): Promise<ChatInfo[]> {
    const chats = groupChats(await this.api.conversations(), this.self, await this.api.held());
    this.chats = new Map(chats.map((chat) => [chat.chatId, chat]));
    return chats.map((chat) => this.toInfo(chat));
  }

  private toInfo(chat: Chat): ChatInfo {
    const lastSeq = seqOf(chat.chains[0].last);
    return {
      remoteId: chat.chatId,
      kind: chat.accounts.length > 1 ? 'group' : 'direct',
      title: null,
      members: chat.accounts.map((account) => toPeer(account, this.self.domain)),
      lastSeq,
      readInboxSeq: this.readUpTo(chat, lastSeq),
      // The API has no read receipts.
      readOutboxSeq: null,
    };
  }

  /** How far the person has read, as well as the server lets us know. */
  private readUpTo(chat: Chat, lastSeq: number): number {
    const known = this.state.read.get(chat.chatId);
    if (!chat.chains.some((chain) => chain.unread)) {
      if (known !== lastSeq) this.markRead(chat.chatId, lastSeq);
      return lastSeq;
    }
    if (known !== undefined) return known;
    // Never seen read: only what is certain counts as new, the newest message of the oldest unread chain.
    const unread = chat.chains.filter((chain) => chain.unread).map((chain) => seqOf(chain.last));
    const mark = Math.min(...unread) - 1;
    this.markRead(chat.chatId, mark);
    return mark;
  }

  private markRead(chatId: string, seq: number): void {
    this.state.read.set(chatId, seq);
    this.changed = true;
  }

  async fetchHistory(chatRemoteId: string, afterSeq: number | null, limit: number): Promise<ChatHistoryPage> {
    const chat = this.chats.get(chatRemoteId);
    if (!chat) return { messages: [], highestSeq: null, lowestSeq: null, exhausted: true, reachedStart: false };
    const statuses = await this.threads.gather(chat, (known, below) =>
      afterSeq === null ? known.filter((s) => seqOf(s) > below).length >= limit : below <= afterSeq,
    );
    let taken: ApiStatus[];
    let refreshed: ApiStatus[] = [];
    let exhausted = true;
    if (afterSeq === null) {
      taken = limit > 0 ? statuses.slice(-limit) : [];
    } else {
      const newer = statuses.filter((status) => seqOf(status) > afterSeq);
      let cut = Math.min(limit, newer.length);
      // Never between two statuses of the same moment: the next page starts strictly after it.
      while (cut > 0 && cut < newer.length && seqOf(newer[cut]) === seqOf(newer[cut - 1])) cut++;
      taken = newer.slice(0, cut);
      exhausted = cut === newer.length;
      // The server does not push an edit to its reader (ADR 0029), nor a favourite taken back.
      refreshed = statuses.filter((status) => seqOf(status) <= afterSeq).slice(-REFRESHED);
    }
    if (taken.length === 0) {
      return { messages: [], highestSeq: null, lowestSeq: null, exhausted: true, reachedStart: false };
    }
    const highestSeq = seqOf(taken[taken.length - 1]);
    return {
      messages: taken.map((status) => toMessage(status, this.self)),
      edits: refreshed.filter((status) => status.edited_at).map((status) => this.editOf(status)),
      reactions: (
        await Promise.all([...refreshed, ...taken].map((status) => this.reactionsOf(status, chat)))
      ).flat(),
      highestSeq,
      // A message missing here is no proof that it was deleted: when a status in the middle of a chain
      // goes, the server no longer connects what came before it. So the range that proves a deletion is
      // only what lies above the newest message, and `probeRetracted` asks about the rest by id.
      lowestSeq: afterSeq === null ? highestSeq + 1 : seqOf(taken[0]),
      exhausted,
      reachedStart: false,
    };
  }

  private editOf(status: ApiStatus): ChatEdit {
    const { remoteId, text, mentions, editedAt, sender } = toMessage(status, this.self);
    return { remoteId, text, mentions, editedAt, senderRemoteId: sender?.remoteId ?? null };
  }

  /** Who favourited a status. In a chat of two the count says it; in a group the server is asked. */
  private async reactionsOf(status: ApiStatus, chat: Chat): Promise<ChatReaction[]> {
    const others = Math.max(0, (status.favourites_count ?? 0) - (status.favourited ? 1 : 0));
    if (others === 0) return toReactions(status, []);
    if (chat.accounts.length === 1) return toReactions(status, [handleOf(chat.accounts[0].acct, this.self.domain)]);
    const people = (await this.api.favouritedBy(status.id)).map((a) => handleOf(a.acct, this.self.domain));
    return toReactions(
      status,
      people.filter((handle) => handle !== this.self.handle),
    );
  }

  /** Late messages, edits and favourites, in the order they arrived. See the file comment. */
  async revisions(): Promise<ChatRevision[]> {
    // The server names a deleted status without its chat, so every chat is asked to drop it.
    const retracted = [...this.remembered.deleted];
    this.remembered.deleted.clear();
    const revisions: ChatRevision[] =
      retracted.length === 0 ? [] : [...this.chats.keys()].map((chatRemoteId) => ({ chatRemoteId, retracted }));
    revisions.push(...(await this.vanished(new Set(retracted))));
    if (this.state.arrival === null) {
      // The first run has just read everything; from here on only what arrives counts.
      this.arrivedUpTo((await this.api.notifications(null))[0]?.id);
      return revisions;
    }
    revisions.push(...this.quietEdits());
    let after = this.state.arrival;
    for (let page = 0; page < MAX_NOTIFICATION_PAGES; page++) {
      const notifications = await this.api.notifications(after);
      const newest = notifications[0]?.id;
      if (newest === undefined || newest === after) break;
      for (const { type, status, account } of [...notifications].reverse()) {
        const chatRemoteId = status ? chatOf(status, this.self) : null;
        if (!status || chatRemoteId === null) continue;
        if (type === 'mention') {
          const message = toMessage(status, this.self);
          revisions.push({ chatRemoteId, late: [message] });
          // Older than what was read already, but new to the person: the next run counts it as unread.
          if (message.seq <= (this.state.read.get(chatRemoteId) ?? 0)) this.markRead(chatRemoteId, message.seq - 1);
        } else if (type === 'update') {
          revisions.push({ chatRemoteId, edits: [this.editOf(status)] });
        } else if (type === 'favourite' && account) {
          const reactor = handleOf(account.acct, this.self.domain);
          revisions.push({
            chatRemoteId,
            reactions: [{ remoteId: status.id, reactor, emoji: FAVOURITE, replace: true }],
          });
        }
      }
      after = newest;
    }
    this.arrivedUpTo(after);
    return revisions;
  }

  /**
   * Conversations that end with an OLDER status than in the last run, or are gone: the newer one was
   * deleted, or the person hid the conversation, so the server is asked which. Mastodon announces
   * a deletion only on the stream that carries the whole home timeline.
   */
  private async vanished(known: ReadonlySet<string>): Promise<ChatRevision[]> {
    const { newest } = this.remembered;
    const now: Remembered['newest'] = new Map();
    for (const { chatId, chains } of this.chats.values()) for (const { id, last } of chains) now.set(id, { chatId, last });
    const gone: ChatRevision[] = [];
    for (const [id, { chatId, last }] of newest) {
      const current = now.get(id)?.last;
      if (known.has(last.id) || (current && (current.id === last.id || seqOf(current) > seqOf(last)))) continue;
      const retracted = await this.probeRetracted(chatId, [last.id]);
      if (retracted.length > 0) gone.push({ chatRemoteId: chatId, retracted });
    }
    newest.clear();
    for (const [id, entry] of now) newest.set(id, entry);
    return gone;
  }

  /** Edits of the newest statuses, announced or not; the engine drops the ones it has. */
  private quietEdits(): ChatRevision[] {
    return [...this.chats.values()].flatMap((chat) => {
      const edited = chat.chains.filter((chain) => chain.last.edited_at);
      return edited.length === 0
        ? []
        : [{ chatRemoteId: chat.chatId, edits: edited.map((chain) => this.editOf(chain.last)) }];
    });
  }

  private arrivedUpTo(id: string | undefined): void {
    if (id === undefined || id === this.state.arrival) return;
    this.state.arrival = id;
    this.changed = true;
  }

  /** Ask by id, but only for what this session has not just seen alive, and not without end. */
  async probeRetracted(_chatRemoteId: string, remoteIds: readonly string[]): Promise<string[]> {
    const gone: string[] = [];
    for (const id of remoteIds) {
      if (this.threads.seen.has(id)) continue;
      if (this.probes <= 0) break;
      this.probes--;
      if ((await this.api.status(id)) === null) gone.push(id);
    }
    return gone;
  }

  /** The engine closes a session after it wrote what it was given, so the marks are saved only here. */
  async close(): Promise<void> {
    try {
      if (this.changed) this.store.save(this.state);
    } finally {
      this.onClose();
    }
  }
}
