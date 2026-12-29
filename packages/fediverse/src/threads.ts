/**
 * The statuses of a chat, gathered from the server's conversations.
 *
 * The server keeps one conversation per CHAIN and set of people; a chat is all chains of one set
 * (ADR 0029 §3). Each conversation names its newest status, so walking them newest first yields the
 * newest messages of the chat without reading every chain.
 *
 * A chain takes two requests: the context of its newest status holds that status's own ancestors, but
 * not a branch beside them, so the context of the chain's first status is read too. Everything is kept
 * for the session, because the engine asks for a chat page by page.
 */

import type { ApiConversation, ApiStatus, FediverseApi } from './api.ts';
import { handleOf } from './handle.ts';
import { chatOf, type Self, seqOf } from './map.ts';

export interface Chain {
  /** The server's own id of the conversation. */
  id: string;
  last: ApiStatus;
  unread: boolean;
}

export interface Chat {
  chatId: string;
  accounts: ApiConversation['accounts'];
  /** Newest first. */
  chains: Chain[];
}

/** The server's conversations as chats, the most recently active first. */
export function groupChats(conversations: readonly ApiConversation[], self: Self): Chat[] {
  const chats = new Map<string, Chat>();
  for (const conversation of conversations) {
    const last = conversation.last_status;
    if (!last) continue;
    // The status decides, not the conversation's list of accounts: every message is filed by its own
    // people, and a chat must be the one its newest message is filed under.
    const chatId = chatOf(last, self);
    if (chatId === null) continue;
    let chat = chats.get(chatId);
    if (!chat) {
      const accounts = conversation.accounts.filter((a) => handleOf(a.acct, self.domain) !== self.handle);
      chat = { chatId, accounts, chains: [] };
      chats.set(chatId, chat);
    }
    chat.chains.push({ id: conversation.id, last, unread: conversation.unread });
  }
  const newest = (chat: Chat): number => seqOf(chat.chains[0].last);
  for (const chat of chats.values()) chat.chains.sort((a, b) => seqOf(b.last) - seqOf(a.last));
  return [...chats.values()].sort((a, b) => newest(b) - newest(a));
}

export class ThreadReader {
  /** Every direct status this session has seen, by id: proof that it still exists. */
  readonly seen = new Map<string, ApiStatus>();
  private readonly read = new Map<string, Promise<ApiStatus[]>>();
  private readonly api: FediverseApi;
  private readonly self: Self;

  constructor(api: FediverseApi, self: Self) {
    this.api = api;
    this.self = self;
  }

  /** All statuses reachable from the newest one of a chain, of any set of people. */
  private chain(last: ApiStatus): Promise<ApiStatus[]> {
    let reading = this.read.get(last.id);
    if (!reading) {
      reading = this.readChain(last);
      this.read.set(last.id, reading);
      // A failed read is tried again by the next page, not remembered.
      reading.catch(() => this.read.delete(last.id));
    }
    return reading;
  }

  private async readChain(last: ApiStatus): Promise<ApiStatus[]> {
    const near = await this.api.context(last.id);
    // Deleted since the conversations were listed.
    if (near === null) return [];
    const statuses = [last, ...near.ancestors, ...near.descendants];
    const root = near.ancestors[0];
    if (root) statuses.push(...((await this.api.context(root.id))?.descendants ?? []));
    for (const status of statuses) this.seen.set(status.id, status);
    return statuses;
  }

  /**
   * The messages of a chat, oldest first, down to `enough`: called with what is known so far and the time below which
   * nothing has been read yet, it says whether that will do.
   */
  async gather(chat: Chat, enough: (statuses: readonly ApiStatus[], unreadBelow: number) => boolean): Promise<ApiStatus[]> {
    const found = new Map<string, ApiStatus>();
    for (const { last } of chat.chains) {
      // A chain whose newest status is this old holds nothing newer.
      if (enough([...found.values()], seqOf(last))) break;
      for (const status of await this.chain(last)) {
        if (chatOf(status, this.self) === chat.chatId) found.set(status.id, status);
      }
    }
    return [...found.values()].sort((a, b) => seqOf(a) - seqOf(b) || (a.id < b.id ? -1 : 1));
  }
}
