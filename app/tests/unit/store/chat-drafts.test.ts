import { describe, expect, it } from '@gjsify/unit';

import {
  deleteAccountData,
  listConversations,
  loadChatDrafts,
  pruneChatDrafts,
  rebuildConversations,
  saveChatDraft,
  syncChats,
} from '@curlew/store';
import { telegramFixture } from './chat-fixtures.ts';
import { freshDb } from './fixtures.ts';

const DAY = 24 * 60 * 60 * 1000;
const draft = (text: string) => ({ text, backend: 'telegram', accountId: null });
const texts = (db: ReturnType<typeof freshDb>) =>
  Object.fromEntries([...loadChatDrafts(db)].map(([id, d]) => [id, d.text]));

export default async () => {
  await describe('store/chat-drafts', async () => {
    await it('keeps one draft for a chat, whichever of its ids it was saved under', async () => {
      const db = freshDb();
      try {
        saveChatDraft(db, ['b'], draft('one'));
        saveChatDraft(db, ['a', 'b'], draft('two'));
        expect(texts(db)).toStrictEqual({ a: 'two' });
        expect(loadChatDrafts(db).get('a')).toStrictEqual(draft('two'));
        saveChatDraft(db, ['a', 'b'], null);
        expect(texts(db)).toStrictEqual({});
      } finally {
        db.close();
      }
    });

    await it('survives a sync and a rebuild, and goes with the account', async () => {
      const db = freshDb();
      try {
        const chat = telegramFixture();
        await syncChats(db, chat);
        const { id, accountId, backend } = listConversations(db, {})[0]!;
        saveChatDraft(db, [id], draft('unsent'));
        await syncChats(db, chat, { fullScan: true });
        rebuildConversations(db);
        expect(texts(db)).toStrictEqual({ [id]: 'unsent' });
        deleteAccountData(db, backend, accountId);
        expect(texts(db)).toStrictEqual({});
      } finally {
        db.close();
      }
    });

    await it('drops a draft whose chat is gone, but only after a month', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        const { id } = listConversations(db, {})[0]!;
        saveChatDraft(db, [id], draft('known chat'));
        saveChatDraft(db, ['c-gone'], draft('gone chat'));
        pruneChatDrafts(db, Date.now() + 29 * DAY);
        expect(Object.keys(texts(db)).length).toBe(2);
        pruneChatDrafts(db, Date.now() + 31 * DAY);
        expect(texts(db)).toStrictEqual({ [id]: 'known chat' });
      } finally {
        db.close();
      }
    });
  });
};
