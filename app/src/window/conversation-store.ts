/** Read-side adapter between the canonical store threads and the window's contact-chat view. */

import {
  NO_THREAD_CAPABILITIES,
  threadCapabilitiesOf,
  type ConversationMessage,
  type ThreadCapabilities,
  type ThreadFacts,
} from '@curlew/protocol';
import {
  configPath,
  deleteOwnMessage,
  type ChatDraft,
  getMessagesByRemoteId,
  getRecentMessages,
  type MessageCursor,
  indexDbPath,
  loadAttachments,
  loadChatDrafts,
  loadTranscript,
  pruneChatDrafts,
  saveChatDraft,
  saveTranscript,
  type TranscriptInput,
  mailReplyTarget,
  markConversationRead,
  markConversationUnread,
  openIndexDb,
  searchConversationMessageIds,
  setMessageText,
  setOwnReaction,
  type MailReplyTarget,
} from '@curlew/store';

import { existsSync } from 'node:fs';

import { loadConfig } from '../core/config.ts';
import { backendsList } from '../core/actions/backends.ts';
import type { ListEntry } from './conversation-list-model.ts';

import { PAGE_SIZE, type ShownMessage } from './conversation-model.ts';

// The view opens on the newest page of a conversation and reads older ones as it is scrolled up;
// a person with years of mail would otherwise block the main loop while every body is read and
// every bubble is built.
const BODY_LIMIT = 8000;

export function loadConversationMessages(
  entry: ListEntry,
  dbPath = indexDbPath(),
  cfgPath = configPath(),
): ShownMessage[] {
  return loadPage(entry, undefined, dbPath, cfgPath);
}

/** What the thread can do (ADR 0015): the backend's manifest, narrowed by what is known of the thread. */
export function threadCapabilitiesFor(facts: ThreadFacts, cfgPath = configPath()): ThreadCapabilities {
  const status = backendsList(cfgPath).backends.find((b) => b.name === facts.backend);
  return status ? threadCapabilitiesOf(status.capabilities, facts) : NO_THREAD_CAPABILITIES;
}

/** Keeps the person's reaction in the index, so reopening the chat shows it before any sync does. */
export function recordOwnReaction(messageId: string, emoji: string | null, dbPath = indexDbPath()): void {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    setOwnReaction(db, messageId, emoji);
  } finally {
    db.close();
  }
}

/** Updates a chat message's text in the index, used as a local echo of the person's own edit. */
export function recordOwnEdit(messageId: string, text: string, dbPath = indexDbPath()): void {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    setMessageText(db, messageId, text);
  } finally {
    db.close();
  }
}

/** The person read (or marked unread) these conversations: the local read position, kept apart from the network's. */
export function recordConversationRead(ids: readonly string[], read: boolean, dbPath = indexDbPath()): void {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    for (const id of ids) {
      if (read) markConversationRead(db, id);
      else markConversationUnread(db, id);
    }
  } finally {
    db.close();
  }
}

/** The unsent text of every chat; none when there is no index or it is busy. */
export function readDrafts(dbPath = indexDbPath()): Map<string, ChatDraft> {
  if (!existsSync(dbPath)) return new Map();
  try {
    const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
    try {
      pruneChatDrafts(db);
      return loadChatDrafts(db);
    } finally {
      db.close();
    }
  } catch {
    return new Map();
  }
}

/** Keeps or, with null, removes the unsent text of one chat. Throws when the index is busy. */
export function recordDraft(ids: readonly string[], draft: ChatDraft | null, dbPath = indexDbPath()): void {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    saveChatDraft(db, ids, draft);
  } finally {
    db.close();
  }
}

/** Removes a chat message from the index, used as a local echo of the person's own deletion. */
export function recordOwnDeletion(messageId: string, dbPath = indexDbPath()): void {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    deleteOwnMessage(db, messageId);
  } finally {
    db.close();
  }
}

/** The page of messages just before `oldest`, the oldest one on screen. */
export function loadOlderMessages(
  entry: ListEntry,
  oldest: MessageCursor,
  dbPath = indexDbPath(),
  cfgPath = configPath(),
): ShownMessage[] {
  return loadPage(entry, oldest, dbPath, cfgPath);
}

/**
 * The messages that `remoteIds` name in this conversation: what a reply quotes when the quoted
 * message is older than the page on screen.
 */
export function loadQuotedMessages(
  entry: ListEntry,
  remoteIds: readonly string[],
  dbPath = indexDbPath(),
  cfgPath = configPath(),
): ShownMessage[] {
  return read(dbPath, cfgPath, (db, overrides) =>
    getMessagesByRemoteId(db, entry.conversationIds, remoteIds, {
      includeBodies: true,
      maxBodyChars: BODY_LIMIT,
      overrides,
    }),
  );
}

function loadPage(
  entry: ListEntry,
  before: MessageCursor | undefined,
  dbPath: string,
  cfgPath: string,
): ShownMessage[] {
  return read(dbPath, cfgPath, (db, overrides) =>
    getRecentMessages(db, entry.conversationIds, {
      limit: PAGE_SIZE,
      ...(before ? { before } : {}),
      includeBodies: true,
      maxBodyChars: BODY_LIMIT,
      overrides,
    }),
  );
}

/** Reads messages with `fetch` and gives each its attachment parts. */
function read(
  dbPath: string,
  cfgPath: string,
  fetch: (
    db: ReturnType<typeof openIndexDb>,
    overrides: ReturnType<typeof loadConfig>['senders'],
  ) => ShownMessage[],
): ShownMessage[] {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    const { senders } = loadConfig(cfgPath);
    const canFetch = new Map(
      backendsList(cfgPath).backends.map((status) => [status.name, status.capabilities.attachmentsRead]),
    );
    const page = fetch(db, senders);
    // The parts are metadata only; the bytes are fetched when the person looks at them.
    for (const message of page) {
      if (!message.hasAttachments || message.notice) continue;
      const backendCanFetch = canFetch.get(message.ref.backend) ?? false;
      message.attachments = loadAttachments(db, message.ref).map((a) => ({
        ...a,
        backendCanFetch,
      }));
    }
    return page;
  } finally {
    db.close();
  }
}

export function loadMailReplyTarget(
  message: ConversationMessage | null,
  dbPath = indexDbPath(),
): MailReplyTarget | null {
  if (!message || message.backend !== 'mail') return null;
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    return mailReplyTarget(db, message.ref);
  } finally {
    db.close();
  }
}

/** Ids of the messages of `entry` matching `text`, newest first; empty on no index or a failed read. */
export function loadSearchMatchIds(entry: ListEntry, text: string, dbPath = indexDbPath()): string[] {
  if (!existsSync(dbPath)) return [];
  try {
    const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
    try {
      return searchConversationMessageIds(db, entry.conversationIds, text);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/** The cached transcript text of one voice note, or null when none was made yet. */
export function loadCachedTranscript(
  messageId: string,
  index: number,
  dbPath = indexDbPath(),
): string | null {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    return loadTranscript(db, messageId, index)?.text ?? null;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Keeps a finished transcript so a second look costs no CPU. */
export function recordTranscript(
  messageId: string,
  index: number,
  transcript: TranscriptInput,
  dbPath = indexDbPath(),
): void {
  const db = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    saveTranscript(db, messageId, index, transcript);
  } finally {
    db.close();
  }
}
