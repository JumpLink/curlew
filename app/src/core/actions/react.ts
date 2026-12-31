/**
 * React to one message of a chat: the person's emoji on it, or none.
 *
 * The same road as `sendMessage` — ask the daemon that holds the account first, else open a
 * sender of our own — but with nothing to plan, log as a message or index: a reaction is not a
 * message. The write log still records it, because it reached the network.
 *
 * Two entries, like a send (ADR 0008): `reactToMessage` is the person's path and checks no grant;
 * `reactAsAgent` is what the MCP tool calls, and settles write access to the chat (ADR 0009) first.
 */

import {
  chatMessageFacts,
  configPath,
  getConversationHeader,
  indexDbPath,
  openIndexDb,
  setOwnReaction,
} from '@curlew/store';
import type { MessageBackend, MessageSender, ReplyTarget } from '@curlew/protocol';
import { _, fmt } from '@curlew/protocol';
import { type AllowReason, previewOf, requireAccess } from '../access.ts';
import { loadConfig } from '../config.ts';
import { demoActive } from '../demo/active.ts';
import { targetOf } from '../lib/chat-target.ts';
import type { DaemonSendClient } from '../lib/daemon-send-client.ts';
import type { WriteFrontend } from '../write-log.ts';
import { type AgentAccess, agentGate } from './access.ts';
import { openIndex } from './index-sync.ts';
import { findAccountBackend, isSelf, refuseIfPaused, refuseOutsidePin, sendTarget } from './send.ts';
import { writeThroughSender } from './sender-write.ts';

export interface ReactParams {
  accountId: string;
  /** The chat's address, as for a send. */
  to: string;
  target: ReplyTarget;
  /** The emoji to react with; null takes the person's reaction back. */
  emoji: string | null;
  /** With `emoji: null`: the emoji being taken back (see `SendingReaction.previous`). */
  previous?: string;
  frontend: WriteFrontend;
  dbPath?: string;
  configPath?: string;
  writeLogPath?: string;
  /** Injected by tests: the backend that opens the sender. */
  backend?: MessageBackend;
  /** Injected by tests: how a request reaches a running daemon. */
  daemon?: DaemonSendClient;
}

/** Put one reaction on the wire through an open handle. Shared by the direct path and the daemon. */
export async function reactThrough(
  sender: MessageSender,
  request: { to: string; target: ReplyTarget; emoji: string | null; previous?: string },
  backendName: string,
): Promise<void> {
  if (!sender.features.reactions || sender.react === undefined) {
    throw new Error(fmt(_('{backend} cannot send a reaction'), { backend: backendName }));
  }
  await sender.react(request);
}

export async function reactToMessage(params: ReactParams): Promise<void> {
  const request = {
    to: params.to,
    target: params.target,
    emoji: params.emoji,
    ...(params.previous === undefined ? {} : { previous: params.previous }),
  };
  await writeThroughSender(params, {
    wire: {
      reaction: {
        target: params.target,
        emoji: params.emoji,
        ...(request.previous === undefined ? {} : { previous: request.previous }),
      },
    },
    logId: `reaction:${params.target.remoteId}`,
    check: (backend) => {
      if (!backend.manifest.capabilities.reactions) {
        throw new Error(fmt(_('{backend} cannot send a reaction'), { backend: backend.manifest.name }));
      }
    },
    apply: (sender, backendName) => reactThrough(sender, request, backendName),
  });
}

/** How much of the answered message a reaction carries for networks that quote its content. */
const REACTION_TEXT_MAX_CHARS = 500;

export interface AgentReactParams {
  /** The conversation id from `conversations_list`. */
  conversationId: string;
  /** The message's index id from `conversations_get` (`id`, not the network's `ref.remoteId`). */
  messageId: string;
  /** The emoji to react with; null takes the person's reaction back. */
  emoji: string | null;
  frontend: WriteFrontend;
  /** Which session asks and where the prompt goes. Defaults to this process's. */
  agent?: Pick<AgentAccess, 'session' | 'port'>;
  dbPath?: string;
  configPath?: string;
  writeLogPath?: string;
  /** Injected by tests: the backend that opens the sender. */
  backend?: MessageBackend;
  /** Injected by tests: how a request reaches a running daemon. */
  daemon?: DaemonSendClient;
}

export interface AgentReactResult {
  backend: string;
  /** The grant target: `<account>/<address>`. */
  target: string;
  messageId: string;
  /** What the message carries now from the person: the emoji, or null once taken back. */
  emoji: string | null;
  /** Why the agent may do this (a rule, the person's own chat, or an answer to the prompt). */
  accessReason: AllowReason;
}

/**
 * React to a chat message as an agent. Reacting is a write into the chat, so it needs what a send
 * to that chat needs (ADR 0009): a rule, the person's own address, or an answer to the prompt. The
 * refusal comes before any connection opens. The agent names the message by its index id; the
 * network id, the author and the text a network wants come from the index, never from the caller.
 */
export async function reactAsAgent(params: AgentReactParams): Promise<AgentReactResult> {
  if (demoActive()) throw new Error(_('Demo mode: nothing is sent.'));
  const config = loadConfig(params.configPath ?? configPath());
  const dbPath = params.dbPath ?? indexDbPath();
  const db = openIndex(dbPath);
  let facts: ReturnType<typeof chatMessageFacts>;
  let conversation: ReturnType<typeof getConversationHeader>;
  try {
    facts = chatMessageFacts(db, params.messageId);
    conversation = facts === null ? null : getConversationHeader(db, facts.conversationId);
  } finally {
    db.close();
  }
  if (facts === null || conversation === null || facts.conversationId !== params.conversationId) {
    throw new Error(
      fmt(_('no chat message {message} in conversation {conversation} — `conversations_get` lists them'), {
        message: params.messageId,
        conversation: params.conversationId,
      }),
    );
  }
  if (params.emoji === null && facts.ownReaction === null) {
    throw new Error(_('there is no reaction of yours on this message to take back'));
  }
  const to = targetOf(conversation, facts.chatId === null ? null : { chatId: facts.chatId });
  if (to === null) {
    throw new Error(_('curlew does not know where this chat is written to — nothing was sent'));
  }
  refuseIfPaused(config, facts.accountId);
  const found = await findAccountBackend(config, facts.accountId, params.backend);
  if (found === null) {
    throw new Error(
      fmt(_('no account {account} — `curlew accounts list` shows them'), { account: facts.accountId }),
    );
  }
  await refuseOutsidePin(config, found.backend.manifest.name, { accountId: facts.accountId, to, dbPath });
  const accessReason = await requireAccess(
    agentGate(config, { frontend: params.frontend === 'mcp' ? 'mcp' : 'cli', ...params.agent }),
    {
      account: facts.accountId,
      contact: to,
      kind: 'write',
      writesTo: conversation.id,
      self: await isSelf(found.backend, found.account.id, to),
      preview: previewOf(params.emoji ?? undefined),
    },
  );
  const text = facts.body?.trim().slice(0, REACTION_TEXT_MAX_CHARS);
  const target: ReplyTarget = {
    remoteId: facts.remoteId,
    ...(facts.clientId ? { clientId: facts.clientId } : {}),
    ...(facts.fromSelf ? { fromSelf: true } : {}),
    ...(text ? { text } : {}),
  };
  await reactToMessage({
    accountId: facts.accountId,
    to,
    target,
    emoji: params.emoji,
    ...(params.emoji === null && facts.ownReaction !== null ? { previous: facts.ownReaction } : {}),
    frontend: params.frontend,
    dbPath,
    ...(params.configPath === undefined ? {} : { configPath: params.configPath }),
    ...(params.writeLogPath === undefined ? {} : { writeLogPath: params.writeLogPath }),
    backend: found.backend,
    ...(params.daemon === undefined ? {} : { daemon: params.daemon }),
  });
  // The window does the same: reopening the chat shows the reaction before any sync brings it.
  const after = openIndexDb(dbPath, { busyTimeoutMs: 300 });
  try {
    setOwnReaction(after, params.messageId, params.emoji);
  } catch {
    // Delivered; the network's own echo lands on the same key at the next sync.
  } finally {
    after.close();
  }
  return {
    backend: found.backend.manifest.name,
    target: sendTarget(facts.accountId, to),
    messageId: params.messageId,
    emoji: params.emoji,
    accessReason,
  };
}
