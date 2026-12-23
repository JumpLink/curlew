import { describe, expect, it } from '@gjsify/unit';

import type { ContactDTO } from '@curlew/protocol';
import {
  conversationsCurrent,
  deleteMessages,
  deleteOwnMessage,
  listConversations,
  markConversationRead,
  migrate,
  rebuildConversations,
  syncChats,
  syncIndex,
  updateFlagsBatch,
  upsertAccount,
} from '@curlew/store';
import { createRebuilds } from '../../../src/core/actions/index-sync.ts';
import { ANNA, chatMessage, telegramFixture } from './chat-fixtures.ts';
import { FakeBackend, freshDb, message } from './fixtures.ts';

/**
 * When a full rebuild may be left out (#639): only while nothing it reads has changed, whoever
 * changed it. A missed input is a list that stays wrong, so each one has a case here.
 */

const CONTACTS: ContactDTO[] = [
  {
    uid: 'contact-anna',
    name: 'Anna E.',
    org: null,
    emails: ['anna@example.org'],
    phones: ['+49 151 0000000'],
  },
];

type Db = ReturnType<typeof freshDb>;

/** An index with two mails and the chats of the fixture, built once. */
async function builtIndex() {
  const db = freshDb();
  const mail = new FakeBackend();
  mail.put('INBOX', [message(1, 'One'), message(2, 'Two', 'text', { messageId: '<two@example.org>' })]);
  const chat = telegramFixture();
  await syncIndex(db, mail);
  await syncChats(db, chat);
  rebuildConversations(db);
  return { db, mail, chat };
}

const mailConversation = (db: Db): string =>
  String(
    (db.prepare("SELECT id FROM conversations WHERE backend = 'mail' ORDER BY id").get() as { id: string })
      .id,
  );

export default async () => {
  await describe('store/rebuild-state', async () => {
    await it('is current after a rebuild and after syncs that bring nothing new', async () => {
      const { db, mail, chat } = await builtIndex();
      try {
        expect(conversationsCurrent(db)).toBe(true);
        await syncIndex(db, mail, { fullScan: true });
        await syncChats(db, chat);
        expect(conversationsCurrent(db)).toBe(true);
      } finally {
        db.close();
      }
    });

    await it('stays current when only chat messages and chat read positions change', async () => {
      const { db, chat } = await builtIndex();
      try {
        chat.post('1001', chatMessage('1001', 90, ANNA, 'one more'));
        await syncChats(db, chat);
        const direct = listConversations(db, {}).find((c) => c.backend !== 'mail');
        expect(markConversationRead(db, direct!.id)).toBe(true);
        expect(conversationsCurrent(db)).toBe(true);
      } finally {
        db.close();
      }
    });

    const changes: Array<[string, (index: Awaited<ReturnType<typeof builtIndex>>) => unknown]> = [
      [
        'a new mail',
        ({ db, mail }) => {
          mail.put('INBOX', [...mail.messages.get('INBOX')!, message(3, 'Three')]);
          return syncIndex(db, mail);
        },
      ],
      [
        'a read flag',
        ({ db }) => updateFlagsBatch(db, 'acct', 'INBOX', [{ uid: 1, seen: true, flagged: false }]),
      ],
      ['a mail removed', ({ db }) => deleteMessages(db, 'acct', 'INBOX', [1])],
      [
        'another own address',
        ({ db }) => upsertAccount(db, { id: 'acct', identity: 'new@example.com', provider: 'x' }),
      ],
      ['a mail conversation read here', ({ db }) => markConversationRead(db, mailConversation(db))],
      [
        'a mail deleted for everyone',
        ({ db }) => {
          const row = db
            .prepare("SELECT id FROM conversation_messages WHERE remote_id = '<two@example.org>'")
            .get();
          expect(deleteOwnMessage(db, String((row as { id: string }).id))).toBe(true);
        },
      ],
      [
        'a renamed chat peer',
        ({ db, chat }) => {
          chat.post('1001', chatMessage('1001', 91, { ...ANNA, displayName: 'Anna Renamed' }, 'new name'));
          db.exec("UPDATE chat_peers SET display_name = 'Anna Renamed' WHERE peer_id = '1001'");
        },
      ],
    ];
    for (const [name, change] of changes) {
      await it(`is out of date after ${name}, and current again after a rebuild`, async () => {
        const index = await builtIndex();
        try {
          await change(index);
          expect(conversationsCurrent(index.db)).toBe(false);
          rebuildConversations(index.db);
          expect(conversationsCurrent(index.db)).toBe(true);
        } finally {
          index.db.close();
        }
      });
    }

    await it('is out of date with another address book', async () => {
      const { db } = await builtIndex();
      try {
        expect(conversationsCurrent(db, { contacts: CONTACTS })).toBe(false);
        rebuildConversations(db, { contacts: CONTACTS });
        expect(conversationsCurrent(db, { contacts: CONTACTS })).toBe(true);
        expect(conversationsCurrent(db)).toBe(false);
      } finally {
        db.close();
      }
    });

    await it('stays out of date when mail arrives while a rebuild runs', async () => {
      const { db } = await builtIndex();
      try {
        deleteMessages(db, 'acct', 'INBOX', [1]);
        let wrote = false;
        rebuildConversations(db, {
          onChunk: () => {
            if (wrote) return;
            wrote = true;
            updateFlagsBatch(db, 'acct', 'INBOX', [{ uid: 2, seen: true, flagged: false }]);
          },
        });
        expect(wrote).toBe(true);
        expect(conversationsCurrent(db)).toBe(false);
      } finally {
        db.close();
      }
    });

    await it('keeps what the person reads while a rebuild runs', async () => {
      const { db } = await builtIndex();
      try {
        const [kept, changed] = db
          .prepare("SELECT id, title FROM conversations WHERE backend = 'mail' ORDER BY title")
          .all() as Array<{ id: string; title: string }>;
        expect([kept!.title, changed!.title]).toStrictEqual(['One', 'Two']);
        updateFlagsBatch(db, 'acct', 'INBOX', [{ uid: 2, seen: true, flagged: false }]);
        let read = false;
        rebuildConversations(db, {
          // The first chunk writes the other conversation; the messages are still to come.
          onChunk: () => {
            if (!read) read = markConversationRead(db, kept!.id);
          },
        });
        expect(read).toBe(true);
        const state = db
          .prepare(
            `SELECT c.unread_count, m.seen FROM conversations c
               JOIN conversation_messages m ON m.conversation_id = c.id WHERE c.id = ?`,
          )
          .get(kept!.id) as { unread_count: number; seen: number };
        expect([Number(state.unread_count), Number(state.seen)]).toStrictEqual([0, 1]);
        expect(conversationsCurrent(db)).toBe(false);
      } finally {
        db.close();
      }
    });

    await it('is out of date when a rebuild was cut off', async () => {
      const { db } = await builtIndex();
      try {
        deleteMessages(db, 'acct', 'INBOX', [1]);
        expect(() =>
          rebuildConversations(db, {
            onChunk: () => {
              throw new Error('killed');
            },
          }),
        ).toThrow(/killed/);
        expect(conversationsCurrent(db)).toBe(false);
      } finally {
        db.close();
      }
    });

    await it('is out of date in an index from before v36', async () => {
      const { db, mail } = await builtIndex();
      try {
        db.exec("DELETE FROM schema_meta WHERE key = 'conversations_built'");
        for (const write of ['insert', 'update', 'delete']) db.exec(`DROP TRIGGER messages_changed_${write}`);
        db.exec("UPDATE schema_meta SET value = '35' WHERE key = 'schema_version'");
        migrate(db);
        expect(conversationsCurrent(db)).toBe(false);
        rebuildConversations(db);
        expect(conversationsCurrent(db)).toBe(true);
        mail.put('INBOX', [...mail.messages.get('INBOX')!, message(3, 'Three')]);
        await syncIndex(db, mail);
        expect(conversationsCurrent(db)).toBe(false);
      } finally {
        db.close();
      }
    });
  });

  await describe('core/index-sync rebuilds after a pull sync', async () => {
    await it('does a full one first, then only when an input changed, and links chats in between', async () => {
      const { db, mail, chat } = await builtIndex();
      let full = 0;
      let contacts: ContactDTO[] | null = null;
      const { afterSync } = createRebuilds(
        async (index, known) => {
          full++;
          return {
            ...rebuildConversations(index, { contacts: known ?? [] }),
            contacts: known?.length ?? null,
          };
        },
        async () => contacts,
      );
      try {
        const first = await afterSync(db);
        expect(full).toBe(1);
        chat.post('1001', chatMessage('1001', 90, ANNA, 'one more'));
        await syncChats(db, chat);
        expect(await afterSync(db)).toStrictEqual(first);
        expect(full).toBe(1);
        const unlinked = db
          .prepare(
            'SELECT count(*) AS n FROM conversation_messages WHERE sender_peer_id IS NOT NULL AND sender_participant_id IS NULL',
          )
          .get() as { n: number };
        expect(Number(unlinked.n)).toBe(0);
        contacts = CONTACTS;
        expect((await afterSync(db)).contacts).toBe(1);
        expect(full).toBe(2);
        mail.put('INBOX', [...mail.messages.get('INBOX')!, message(3, 'Three')]);
        await syncIndex(db, mail);
        expect((await afterSync(db)).messages).toBe(first.messages + 1);
        expect(full).toBe(3);
      } finally {
        db.close();
      }
    });
  });
};
