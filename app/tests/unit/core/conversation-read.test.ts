import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AddressKind, Conversation } from '@curlew/protocol';
import type { AccessAsk, AccessPort } from '../../../src/core/access.ts';
import type { PolicyRule } from '../../../src/core/agent-access.ts';
import type { AgentAccess } from '../../../src/core/actions/access.ts';
import { chatSaveAttachment } from '../../../src/core/actions/chat-attachment.ts';
import { conversationsShow } from '../../../src/core/actions/conversations.ts';
import { openIndex } from '../../../src/core/actions/index-sync.ts';
import { chatPeople } from '../../../src/core/lib/chat-target.ts';

/** What an agent has to be allowed for one chat: its own address or the group, nothing per network or member. */

// Synthetic accounts, people and addresses only.
const ACCOUNT = 'telegram-abc';
const DIRECT = `telegram:${ACCOUNT}:42`;
const GROUP = `telegram:${ACCOUNT}:-100`;
const EMPTY_GROUP = `telegram:${ACCOUNT}:-200`;
const GHOST_GROUP = `telegram:${ACCOUNT}:-300`;
const SECOND = `telegram:${ACCOUNT}:52`;

const ANNA: Array<[AddressKind, string]> = [
  ['phone', '+15550100'],
  ['email', 'anna@example.org'],
  ['telegram', '42'],
  ['signal', 'anna-aci'],
];
const BEN: Array<[AddressKind, string]> = [
  ['phone', '+15550101'],
  ['telegram', '43'],
];

const CLEO: Array<[AddressKind, string]> = [
  ['telegram', '51'],
  ['telegram', '52'],
];

function seed(dbPath: string): void {
  const db = openIndex(dbPath);
  try {
    const conversation = db.prepare(
      `INSERT INTO conversations (id, backend, account_id, kind, title, classification, classification_reason)
       VALUES (?, 'telegram', ?, ?, ?, 'chat', 'synthetic')`,
    );
    const cursor = db.prepare(
      `INSERT INTO chat_cursors (conversation_id, backend, account_id, chat_id, kind) VALUES (?, 'telegram', ?, ?, ?)`,
    );
    const message = db.prepare(
      `INSERT INTO conversation_messages
         (id, conversation_id, backend, account_id, presentation, remote_id, has_attachments,
          classification, classification_reason, from_self, sent_at)
       VALUES (?, ?, 'telegram', ?, 'bubble', ?, 0, 'chat', 'synthetic', 0, '2026-01-01T10:00:00.000Z')`,
    );
    for (const [id, chatId, kind, title] of [
      [DIRECT, '42', 'direct', null],
      [GROUP, '-100', 'group', 'Book club'],
      [EMPTY_GROUP, '-200', 'group', 'Quiet group'],
      [GHOST_GROUP, '-300', 'group', 'Ghost group'],
      [SECOND, '52', 'direct', null],
    ] as const) {
      conversation.run(id, ACCOUNT, kind, title);
      cursor.run(id, ACCOUNT, chatId, kind);
      message.run(`m${chatId}`, id, ACCOUNT, `${chatId}/1`);
    }
    for (const [person, addresses, chats] of [
      ['p-anna', ANNA, [DIRECT, GROUP]],
      ['p-ben', BEN, [GROUP, GHOST_GROUP]],
      // Two accounts on one network, and somebody the network names no address of.
      ['p-cleo', CLEO, [SECOND]],
      ['p-ghost', [], [GHOST_GROUP]],
    ] as const) {
      db.prepare('INSERT INTO participants (id, display_name) VALUES (?, ?)').run(person, person);
      for (const [kind, value] of addresses) {
        db.prepare('INSERT INTO participant_addresses (participant_id, kind, value) VALUES (?, ?, ?)').run(
          person,
          kind,
          value,
        );
      }
      for (const chat of chats) {
        db.prepare(
          'INSERT INTO conversation_participants (conversation_id, participant_id) VALUES (?, ?)',
        ).run(chat, person);
      }
    }
  } finally {
    db.close();
  }
}

/** Run `read` as an agent under these rules; every question is answered with a refusal and returned. */
async function asked(
  rules: PolicyRule[],
  read: (paths: { dbPath: string; configPath: string }, agent: AgentAccess) => Promise<unknown>,
): Promise<{ questions: AccessAsk[]; error: string | null }> {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-conversation-read-'));
  const paths = { dbPath: join(dir, 'index.db'), configPath: join(dir, 'config.json') };
  writeFileSync(paths.configPath, JSON.stringify({ ui: { ai: true }, agentAccess: { rules } }));
  const questions: AccessAsk[] = [];
  const port: AccessPort = {
    request: async (ask) => {
      questions.push(ask);
      return { allowed: false, reason: 'denied' };
    },
  };
  try {
    seed(paths.dbPath);
    await read(paths, { frontend: 'mcp', session: 's', port, isSelf: async () => false });
    return { questions, error: null };
  } catch (error) {
    return { questions, error: error instanceof Error ? error.message : String(error) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const show = (id: string) => (paths: { dbPath: string; configPath: string }, agent: AgentAccess) =>
  conversationsShow({ id, includeBodies: true, agent, ...paths });
const save = (remoteId: string) => (paths: { dbPath: string; configPath: string }, agent: AgentAccess) =>
  chatSaveAttachment({
    ref: { backend: 'telegram', accountId: ACCOUNT, remoteId },
    index: 0,
    agent,
    ...paths,
  });

export default async () => {
  await describe('reading a one-to-one chat as an agent', async () => {
    await it('asks about the address of the chat, not about every address of the person', async () => {
      const { questions } = await asked([], show(DIRECT));
      expect(questions.length).toBe(1);
      expect(questions[0].contact).toBe('42');
      expect(questions[0].contacts).toBe(undefined);
    });

    await it('needs one rule, for the messages and the attachments', async () => {
      const rules: PolicyRule[] = [{ account: ACCOUNT, contact: '42', read: 'allow' }];
      const shown = await asked(rules, show(DIRECT));
      expect(shown.error).toBe(null);
      const saved = await asked(rules, save('42/1'));
      expect(saved.questions.length).toBe(0);
      expect((await asked([], save('42/1'))).questions[0].contact).toBe('42');
    });

    await it('is not opened by a rule for another address, and stays closed by a deny on one', async () => {
      const phone = { account: ACCOUNT, contact: '+15550100' };
      expect((await asked([{ ...phone, read: 'allow' }], show(DIRECT))).questions.length).toBe(1);
      const denied = await asked(
        [
          { account: ACCOUNT, contact: '42', read: 'allow' },
          { ...phone, read: 'deny' },
        ],
        show(DIRECT),
      );
      expect(denied.questions.length).toBe(0);
      expect(denied.error).not.toBe(null);
    });
  });

  await describe('reading the chat of a person with two accounts on one network', async () => {
    await it('asks about the account the chat is with, and only a rule for that one opens it', async () => {
      expect((await asked([], show(SECOND))).questions[0].contact).toBe('52');
      const rule = (contact: string): PolicyRule[] => [{ account: ACCOUNT, contact, read: 'allow' }];
      expect((await asked(rule('51'), show(SECOND))).questions.length).toBe(1);
      expect((await asked(rule('52'), show(SECOND))).error).toBe(null);
    });
  });

  await describe('reading a group as an agent', async () => {
    await it('does not skip a member without an address when all others are allowed', async () => {
      const ben: PolicyRule = { account: ACCOUNT, contact: '43', read: 'allow' };
      const { questions } = await asked([ben], show(GHOST_GROUP));
      expect(questions.length).toBe(1);
      expect(questions[0].conversation).toBe(GHOST_GROUP);
      // Named members would be settled by their own rules, and the one without an address with them.
      expect(questions[0].contacts).toStrictEqual([]);
      for (const rule of [
        { account: ACCOUNT, conversation: GHOST_GROUP, read: 'allow' },
        { account: ACCOUNT, read: 'allow' },
      ] as PolicyRule[]) {
        expect((await asked([ben, rule], show(GHOST_GROUP))).error).toBe(null);
      }
    });

    await it('asks once about the group and counts people, not addresses', async () => {
      const { questions } = await asked([], show(GROUP));
      expect(questions.length).toBe(1);
      expect(questions[0].conversation).toBe(GROUP);
      expect([...(questions[0].contacts ?? [])].sort()).toEqualArray(['42', '43']);
    });

    await it('a group rule covers messages and attachments', async () => {
      const rules: PolicyRule[] = [{ account: ACCOUNT, conversation: GROUP, read: 'allow' }];
      expect((await asked(rules, show(GROUP))).error).toBe(null);
      expect((await asked(rules, save('-100/1'))).questions.length).toBe(0);
      expect((await asked([], save('-100/1'))).questions[0].conversation).toBe(GROUP);
    });

    await it('asks about a group nobody is known in, never about the whole account', async () => {
      const { questions } = await asked([], show(EMPTY_GROUP));
      expect(questions[0].conversation).toBe(EMPTY_GROUP);
      expect(questions[0].title).toBe('Quiet group');
      const rules: PolicyRule[] = [{ account: ACCOUNT, conversation: EMPTY_GROUP, read: 'allow' }];
      expect((await asked(rules, show(EMPTY_GROUP))).error).toBe(null);
    });
  });

  await describe('chatPeople', async () => {
    const conversation = (
      backend: string,
      kind: Conversation['kind'],
      people: Array<Array<[AddressKind, string]>>,
    ): Conversation =>
      ({
        id: 'c',
        backend,
        accountId: 'a',
        kind,
        participants: people.map((addresses, index) => ({
          id: `p${index}`,
          displayName: null,
          addresses: addresses.map(([k, value]) => ({ kind: k, value })),
        })),
      }) as unknown as Conversation;
    const names = (c: Conversation, chatId?: string): string =>
      JSON.stringify(chatPeople(c, chatId === undefined ? null : { chatId }).map((p) => p.names));

    await it('knows a Matrix chat by its room and by the person', () => {
      const direct = conversation('matrix', 'direct', [[['matrix', '@anna:example.org']]]);
      expect(names(direct, '!room:example.org')).toBe('[["!room:example.org","@anna:example.org"]]');
    });

    await it('needs every account a group member has on the network', () => {
      const chat = conversation('telegram', 'group', [CLEO]);
      expect(JSON.stringify(chatPeople(chat).map(({ names, needs }) => [names, needs]))).toBe(
        '[[["51","52"],"every"]]',
      );
    });

    await it('keeps an SMS thread to its own number', () => {
      const direct = conversation('sms', 'direct', [
        [
          ['phone', '+15550100'],
          ['phone', '+15550102'],
        ],
      ]);
      expect(names(direct, '+15550102')).toBe('[["+15550102"]]');
    });

    await it('needs every mail address of a person, because a thread can hold mail from each', () => {
      const thread = conversation('mail', 'direct', [
        [
          ['email', 'anna@example.org'],
          ['email', 'anna@example.net'],
          ['phone', '+15550100'],
        ],
      ]);
      expect(names(thread)).toBe('[["anna@example.org"],["anna@example.net"]]');
    });

    await it('falls back to every address of somebody the network has none for', () => {
      const chat = conversation('telegram', 'group', [
        [
          ['phone', '+15550100'],
          ['email', 'a@example.org'],
        ],
      ]);
      expect(names(chat)).toBe('[["+15550100","a@example.org"]]');
    });
  });
};
