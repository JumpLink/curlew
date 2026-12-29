/**
 * What the conversation list is built from: which conversations are read, and how they become one
 * row per person. No `gi://` here, so the window's two loaders and an agent's question about a
 * person (`person-capabilities.ts`) share it and cannot come to different answers.
 */

import type { Conversation } from '@curlew/protocol';
import {
  type ConversationQuery,
  type IndexDatabase,
  listChatRooms,
  listConversations,
  listPeerFeatures,
} from '@curlew/store';

import type { CurlewConfig } from '../core/config.ts';
import { chatOnlyAccountIds, hiddenAccountIds } from '../core/visibility.ts';
import { type ListEntry, type RoomFacts, toEntries } from './conversation-list-model.ts';

// Mail is two orders of magnitude bigger than chat: one shared limit let 480 newsletters push every
// chat but a handful out of the list. Chats are listed whole, mail by its own limit.
const CHAT_LIMIT = 5000;
const MAIL_LIMIT = 500;

/** The reads the list is made of, each with its own limit. */
export function listQueries(config: CurlewConfig): Array<{ query: ConversationQuery; limit: number }> {
  const shared = { excludeAccounts: hiddenAccountIds(config), overrides: config.senders };
  return [
    { query: { ...shared, excludeBackend: 'mail' }, limit: CHAT_LIMIT },
    {
      query: {
        ...shared,
        backend: 'mail',
        chatOnlyAccounts: chatOnlyAccountIds(config),
        emailChat: !config.ui.showAllEmails,
      },
      limit: MAIL_LIMIT,
    },
  ];
}

/** What the rows need besides the conversations themselves. */
export interface ListFacts {
  identities: Map<string, string>;
  rooms: Map<string, RoomFacts>;
  peerFeatures: Map<string, readonly string[]>;
}

export function listFacts(db: IndexDatabase): ListFacts {
  return {
    identities: accountIdentities(db),
    rooms: chatRooms(db),
    peerFeatures: listPeerFeatures(db, 'xmpp'),
  };
}

/** The conversations as rows, one per person, without those of a protocol the person switched off. */
export function entriesOf(
  conversations: readonly Conversation[],
  config: CurlewConfig,
  facts: ListFacts,
): ListEntry[] {
  // Only an explicit `enabled: false` hides a protocol: a config that never mentions one still
  // shows what the index holds, and the person switched this off on purpose.
  const shown = conversations.filter((c) => config.backends[c.backend]?.enabled !== false);
  return toEntries(
    shown,
    config.ui.showAllEmails,
    facts.identities,
    facts.rooms,
    config.mergedPeople,
    config.pins,
    config.contactChoices,
    facts.peerFeatures,
  );
}

/** The whole list in one go, without previews. */
export function readEntries(db: IndexDatabase, config: CurlewConfig): ListEntry[] {
  const conversations = listQueries(config).flatMap(({ query, limit }) =>
    listConversations(db, { ...query, limit }),
  );
  return entriesOf(conversations, config, listFacts(db));
}

/**
 * The chat rows the list needs: Matrix rooms, Telegram, WhatsApp, XMPP, Signal and Fediverse groups, whose
 * composer sends to the chat id rather than to a participant's address (`group:<id>` for Signal,
 * ADR 0024), and SMS threads, whose chat id is the one number of a contact that may have several.
 */
function chatRooms(db: IndexDatabase): Map<string, RoomFacts> {
  return new Map(
    ['matrix', 'telegram', 'whatsapp', 'xmpp', 'signal', 'fediverse', 'sms'].flatMap((backend) => [
      ...listChatRooms(db, backend),
    ]),
  );
}

/**
 * Account id → the address the account is known by, for recognising the chat with oneself: the
 * stored own address when the backend wrote one (WhatsApp, whose identity is a display name),
 * else the identity.
 */
function accountIdentities(db: IndexDatabase): Map<string, string> {
  const rows = db.prepare('SELECT id, identity, address FROM accounts').all() as Array<{
    id: string;
    identity: string | null;
    address: string | null;
  }>;
  const known = rows.map((r) => [r.id, r.address?.trim() || r.identity?.trim() || ''] as const);
  return new Map(known.filter(([, value]) => value !== ''));
}
