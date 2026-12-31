import { applyGrantGate } from '@gjsify/mcp';
import { describe, expect, it } from '@gjsify/unit';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { MessageSender, ReplyTarget } from '@curlew/protocol';
import {
  chatConversationId,
  getConversation,
  rebuildConversations,
  recordSentChatMessage,
} from '@curlew/store';
import { isOwnBareJid, XMPP_MANIFEST } from '@curlew/xmpp';
import type { XmppBackend } from '@curlew/xmpp';

import { reactAsAgent } from '../../../src/core/actions/react.ts';
import { openIndex } from '../../../src/core/actions/index-sync.ts';
import { registerSendTools } from '../../../src/frontends/mcp/tools/send.ts';
import { createRecorder } from '../mcp/recorder.ts';

const ACCOUNT = 'xmpp-abc123';
const ACCOUNT_INFO = { id: ACCOUNT, identity: 'bot@example.org', provider: 'xmpp' };
const FRIEND = 'friend@example.org';

interface Reacted {
  to: string;
  target: ReplyTarget;
  emoji: string | null;
  previous?: string;
}

export default async () => {
  await describe('reacting to a message as an agent (MCP message_react)', async () => {
    const world = async (
      rules: unknown[],
      body: (w: {
        react: (emoji: string | null, conversationId?: string) => Promise<unknown>;
        reacted: Reacted[];
        messageId: string;
        conversationId: string;
        ownEmoji: () => string | undefined;
        logged: () => boolean;
      }) => Promise<void>,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-react-'));
      try {
        const dbPath = join(dir, 'index.db');
        const db = openIndex(dbPath);
        let ids: { conversationId: string; messageId: string };
        try {
          ids = recordSentChatMessage(db, {
            backend: 'xmpp',
            account: ACCOUNT_INFO,
            chatRemoteId: FRIEND,
            clientId: 'oid-1',
            text: 'a synthetic line',
            sentAt: '2026-01-01T10:00:00.000Z',
          });
          // A synced message has the network's id; the local echo's stand-in is replaced here.
          db.prepare('UPDATE conversation_messages SET remote_id = ? WHERE id = ?').run(
            'net-1',
            ids.messageId,
          );
          rebuildConversations(db);
        } finally {
          db.close();
        }
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ ui: { ai: true }, grants: [], agentAccess: { rules } }));
        const reacted: Reacted[] = [];
        const sender = {
          features: { reactions: true },
          react: async (request: Reacted) => {
            reacted.push(request);
          },
          close: async () => {},
        } as unknown as MessageSender;
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          isSelfAddress: async (_id: string, to: string) => isOwnBareJid(ACCOUNT_INFO.identity, to),
          openSender: async () => sender,
        } as unknown as XmppBackend;
        const writeLogPath = join(dir, 'write.log');
        await body({
          react: (emoji, conversationId = ids.conversationId) =>
            reactAsAgent({
              conversationId,
              messageId: ids.messageId,
              emoji,
              frontend: 'mcp',
              dbPath,
              configPath,
              writeLogPath,
              backend,
            }),
          reacted,
          ...ids,
          ownEmoji: () => {
            const check = openIndex(dbPath);
            try {
              return getConversation(check, ids.conversationId)?.messages[0].reactions?.find((r) => r.own)
                ?.emoji;
            } finally {
              check.close();
            }
          },
          logged: () => existsSync(writeLogPath),
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    const ALLOW = [{ account: ACCOUNT, contact: FRIEND, write: 'allow' }];

    await it('reacts through the sender with the network id, and keeps the reaction in the index', async () => {
      await world(ALLOW, async ({ react, reacted, ownEmoji, logged }) => {
        const result = (await react('👍')) as { target: string; emoji: string; accessReason: string };
        expect(reacted.length).toBe(1);
        expect(reacted[0].to).toBe(FRIEND);
        expect(reacted[0].target.remoteId).toBe('net-1');
        expect(reacted[0].target.fromSelf).toBe(true);
        expect(reacted[0].emoji).toBe('👍');
        expect(result.target).toBe(`${ACCOUNT}/${FRIEND}`);
        expect(result.accessReason).toBe('rule');
        expect(ownEmoji()).toBe('👍');
        expect(logged()).toBe(true);
      });
    });

    await it('takes the reaction back with the emoji it is taking back', async () => {
      await world(ALLOW, async ({ react, reacted, ownEmoji }) => {
        await react('👍');
        await react(null);
        expect(reacted.length).toBe(2);
        expect(reacted[1].emoji).toBe(null);
        expect(reacted[1].previous).toBe('👍');
        expect(ownEmoji()).toBe(undefined);
      });
    });

    await it('refuses to take back a reaction that is not there', async () => {
      await world(ALLOW, async ({ react, reacted }) => {
        await expect(react(null)).rejects.toThrow(/no reaction of yours/);
        expect(reacted.length).toBe(0);
      });
    });

    await it('refuses without a rule, before anything is sent or logged', async () => {
      await world([], async ({ react, reacted, logged, ownEmoji }) => {
        await expect(react('👍')).rejects.toThrow(/needs approval/);
        expect(reacted.length).toBe(0);
        expect(logged()).toBe(false);
        expect(ownEmoji()).toBe(undefined);
      });
    });

    await it('refuses where a deny rule names the chat', async () => {
      await world([{ account: ACCOUNT, contact: FRIEND, write: 'deny' }], async ({ react, reacted }) => {
        await expect(react('👍')).rejects.toThrow();
        expect(reacted.length).toBe(0);
      });
    });

    await it('refuses where a deny rule closes the conversation for reading', async () => {
      const conversation = chatConversationId('xmpp', ACCOUNT, FRIEND);
      await world(
        [...ALLOW, { account: ACCOUNT, conversation, read: 'deny' }],
        async ({ react, reacted }) => {
          await expect(react('👍')).rejects.toThrow(/denies reading that chat/);
          expect(reacted.length).toBe(0);
        },
      );
    });

    await it('refuses a message that is not in the conversation named', async () => {
      await world(ALLOW, async ({ react, reacted }) => {
        await expect(react('👍', 'c-somewhere-else')).rejects.toThrow(/no chat message/);
        expect(reacted.length).toBe(0);
      });
    });

    await it('is served by the MCP server with no grant, and passes an omitted emoji as a take-back', async () => {
      const rec = createRecorder();
      const seen: Array<{ conversationId: string; messageId: string; emoji: string | null }> = [];
      registerSendTools(rec.server, undefined, (async (params: {
        conversationId: string;
        messageId: string;
        emoji: string | null;
      }) => {
        seen.push(params);
        return { ok: true };
      }) as never);
      applyGrantGate(rec.server, []);
      expect(rec.names().includes('message_react')).toBe(true);
      expect(rec.find('message_react')?.annotations?.readOnlyHint).toBe(false);
      await rec.handler('message_react')({ conversation_id: 'c-1', message_id: 'm-1', emoji: '❤️' });
      await rec.handler('message_react')({ conversation_id: 'c-1', message_id: 'm-1' });
      expect(seen.length).toBe(2);
      expect(seen[0].emoji).toBe('❤️');
      expect(seen[1].emoji).toBe(null);
    });
  });
};
