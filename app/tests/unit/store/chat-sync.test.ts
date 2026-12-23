import { describe, expect, it } from '@gjsify/unit';

import type { ChatAttachment, ChatSession } from '@curlew/protocol';

import type { ContactDTO } from '@curlew/protocol';
import { ChatRateLimitedError } from '@curlew/protocol';
import {
  chatConversationId,
  chatPeersKey,
  deletedBy,
  getConversation,
  listConversations,
  currentRef,
  loadAttachmentHandle,
  loadAttachments,
  rebuildConversations,
  setOwnReaction,
  recordSentChatMessage,
  relinkChats,
  releaseReceiveLease,
  syncChats,
  syncIndex,
  takeReceiveLease,
  syncStatus,
} from '@curlew/store';
import { ANNA, BEN, chatMessage, FakeChatBackend, telegramFixture } from './chat-fixtures.ts';
import { createRebuilds } from '../../../src/core/actions/index-sync.ts';
import { AT, FakeBackend, freshDb, message } from './fixtures.ts';

/**
 * The chat sync engine against a fake chat network, and chats in the conversation view next to
 * mail: windowed first sync, forward walk, the per-run budget, read state, and the participant
 * directory that turns a Telegram peer with a known phone number into the address-book contact.
 * All content is synthetic.
 */

const ACCOUNT = 'telegram-42';
const DIRECT = chatConversationId('telegram', ACCOUNT, '1001');
const GROUP = chatConversationId('telegram', ACCOUNT, '-4001');
const CHANNEL = chatConversationId('telegram', ACCOUNT, '-1005000');

const CONTACTS: ContactDTO[] = [
  {
    uid: 'contact-anna',
    name: 'Anna E.',
    org: null,
    emails: ['anna@example.org'],
    phones: ['+49 151 0000000'],
  },
];

function count(db: ReturnType<typeof freshDb>, sql: string, ...params: string[]): number {
  const row = db.prepare(sql).get(...params) as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

export default async () => {
  await describe('syncChats', async () => {
    await it('stores reactions of an archive network, several per person, and takes them back by event id', async () => {
      const db = freshDb();
      try {
        const backend = telegramFixture();
        backend.reactions.set('1001', [
          { remoteId: '1001/1', reactor: '1001', emoji: '👍', eventId: 'e1' },
          { remoteId: '1001/1', reactor: '1001', emoji: '❤️', eventId: 'e2' },
          { remoteId: '1001/1', reactor: null, emoji: '👍', eventId: 'e3' },
          { remoteId: '1001/99', reactor: '1001', emoji: '🎉' },
        ]);
        await syncChats(db, backend, { now: AT('2026-08-06T12:00:00Z') });
        rebuildConversations(db);
        const chips = () =>
          (getConversation(db, DIRECT)?.messages[0].reactions ?? [])
            .map((r) => `${r.emoji}${r.count}${r.own ? '*' : ''}`)
            .join(',');
        expect(chips()).toBe('👍2*,❤️1');
        backend.reactions.set('1001', []);
        backend.retractedReactions = ['e1'];
        await syncChats(db, backend, { now: AT('2026-08-06T12:05:00Z'), fullScan: true });
        expect(chips()).toBe('❤️1,👍1*');
        backend.reactions.set('1001', [{ remoteId: '1001/1', reactor: '1001', emoji: null, replace: true }]);
        backend.retractedReactions = [];
        await syncChats(db, backend, { now: AT('2026-08-06T12:10:00Z'), fullScan: true });
        expect(chips()).toBe('👍1*');
        backend.reactions.set('1001', [
          { remoteId: '1001/1', reactor: 'telegram:🎉:1', emoji: '🎉', replaceAll: true },
          { remoteId: '1001/1', reactor: 'telegram:🎉:2', emoji: '🎉' },
        ]);
        await syncChats(db, backend, { now: AT('2026-08-06T12:15:00Z'), fullScan: true });
        expect(chips()).toBe('🎉2');
      } finally {
        db.close();
      }
    });

    await it("keeps the person's own reaction after sending: one at a time, gone when taken back", async () => {
      const db = freshDb();
      try {
        const backend = telegramFixture();
        backend.reactions.set('1001', [{ remoteId: '1001/1', reactor: '1001', emoji: '👍' }]);
        await syncChats(db, backend, { now: AT('2026-08-06T12:00:00Z') });
        rebuildConversations(db);
        const message = getConversation(db, DIRECT)?.messages[0];
        const id = message?.id ?? '';
        const chips = () =>
          (getConversation(db, DIRECT)?.messages[0].reactions ?? [])
            .map((r) => `${r.emoji}${r.count}${r.own ? '*' : ''}`)
            .join(',');
        setOwnReaction(db, id, '👍');
        expect(chips()).toBe('👍2*');
        setOwnReaction(db, id, '❤️');
        expect(chips()).toBe('👍1,❤️1*');
        setOwnReaction(db, id, null);
        expect(chips()).toBe('👍1');
      } finally {
        db.close();
      }
    });

    await it('writes every chat as a conversation of bubbles, with the network ids', async () => {
      const db = freshDb();
      try {
        const result = await syncChats(db, telegramFixture(), { now: AT('2026-08-06T12:00:00Z') });
        expect(result.added).toBe(7);
        expect(result.errors).toBe(0);
        expect(result.accounts[0].chats).toBe(3);
        rebuildConversations(db);
        const direct = getConversation(db, DIRECT);
        expect(direct?.conversation.backend).toBe('telegram');
        expect(direct?.conversation.kind).toBe('direct');
        expect(direct?.messages.length).toBe(3);
        const [first, mine] = direct?.messages ?? [];
        expect(first.presentation).toBe('bubble');
        expect(first.ref.remoteId).toBe('1001/1');
        expect(first.ref.folder === undefined && first.ref.uid === undefined).toBe(true);
        expect(first.senderAddress?.kind).toBe('telegram');
        expect(first.senderAddress?.value).toBe('1001');
        expect(mine.fromSelf).toBe(true);
        expect(mine.senderId).toBe(null);
        expect(getConversation(db, GROUP)?.conversation.kind).toBe('group');
      } finally {
        db.close();
      }
    });

    await it('returns bodies only when asked, capped like mail', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        const bare = getConversation(db, DIRECT);
        expect(bare?.messages[0].bodyText).toBe(undefined);
        const full = getConversation(db, DIRECT, { includeBodies: true, maxBodyChars: 5 });
        expect(full?.messages[0].bodyText).toBe('Komms');
        expect(full?.messages[0].bodyTruncated).toBe(true);
      } finally {
        db.close();
      }
    });

    await it('takes a window on the first sync and walks forward afterwards, without a gap', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      for (let seq = 1; seq <= 30; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
      const db = freshDb();
      try {
        await syncChats(db, backend, { historyDepth: 10 });
        const id = chatConversationId('telegram', ACCOUNT, '1002');
        let messages = getConversation(db, id)?.messages ?? [];
        // The newest ten — older history stays on the server.
        expect(messages.length).toBe(10);
        expect(messages[0].ref.remoteId).toBe('1002/21');

        for (let seq = 31; seq <= 55; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
        backend.calls.length = 0;
        const second = await syncChats(db, backend, { historyDepth: 10, pageSize: 10 });
        expect(second.added).toBe(25);
        // Three pages forward from the cursor: 10 + 10 + 5.
        expect(backend.calls.join(' ')).toBe('1002:30:10 1002:40:10 1002:50:10');
        messages = getConversation(db, id)?.messages ?? [];
        expect(messages.length).toBe(35);
        expect(messages[messages.length - 1].ref.remoteId).toBe('1002/55');

        backend.calls.length = 0;
        const third = await syncChats(db, backend);
        // Caught up: no fetch at all.
        expect(third.added).toBe(0);
        expect(backend.calls.length).toBe(0);
      } finally {
        db.close();
      }
    });

    await it('stops at the per-run budget and continues on the next run', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post('1002', chatMessage('1002', 1, BEN, 'hallo'));
      const db = freshDb();
      try {
        await syncChats(db, backend);
        for (let seq = 2; seq <= 21; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
        const capped = await syncChats(db, backend, { maxMessages: 8, pageSize: 5 });
        expect(capped.added).toBe(8);
        expect(capped.budgetExhausted).toBe(true);
        const resumed = await syncChats(db, backend, { maxMessages: 100 });
        expect(resumed.added).toBe(12);
        expect(resumed.budgetExhausted).toBe(false);
        const id = chatConversationId('telegram', ACCOUNT, '1002');
        expect(getConversation(db, id)?.messages.length).toBe(21);
      } finally {
        db.close();
      }
    });

    await it('leaves a chat out entirely when the budget is spent before it starts', async () => {
      const backend = telegramFixture();
      const db = freshDb();
      try {
        const result = await syncChats(db, backend, { maxMessages: 3, historyDepth: 3 });
        expect(result.budgetExhausted).toBe(true);
        // Most recent first: the channel (1 message) fits. A 3-message window does not fit into
        // the 2 left, and a window is never cut short — nothing would ever back-fill it — so the
        // other two chats have no row yet and the next run starts them fresh.
        expect(result.added).toBe(1);
        expect(listConversations(db).length).toBe(1);
        const next = await syncChats(db, backend, { historyDepth: 3 });
        expect(next.added).toBe(6);
        expect(listConversations(db).length).toBe(3);
      } finally {
        db.close();
      }
    });

    await it('follows the read markers: unread counts, seen, and read by the other side', async () => {
      const backend = telegramFixture();
      const db = freshDb();
      try {
        await syncChats(db, backend);
        rebuildConversations(db);
        let direct = listConversations(db).find((c) => c.id === DIRECT);
        // Anna's #3 is past the read marker (2).
        expect(direct?.unreadCount).toBe(1);
        expect(direct?.hasAttachments).toBe(true);
        const mine = getConversation(db, DIRECT)?.messages.find((m) => m.fromSelf);
        expect(mine?.readByPeer).toBe(true);
        expect(mine?.seen).toBe(true);

        // Read on the phone, no new message: the next sync still picks it up.
        backend.markRead('1001', 3, 2);
        await syncChats(db, backend);
        direct = listConversations(db).find((c) => c.id === DIRECT);
        expect(direct?.unreadCount).toBe(0);
      } finally {
        db.close();
      }
    });

    await it('keeps other chats going when one fails, and retries the failed one next run', async () => {
      const backend = telegramFixture();
      backend.failing.add('-4001');
      const db = freshDb();
      try {
        const result = await syncChats(db, backend);
        expect(result.accounts[0].chatErrors).toBe(1);
        expect(result.accounts[0].chatErrorKinds.other).toBe(1);
        expect(result.accounts[0].chatErrorKinds['rate-limited']).toBe(0);
        expect(result.accounts[0].rateLimited).toBe(null);
        expect(result.accounts[0].error).toBe(null);
        expect(result.added).toBe(4);
        expect(listConversations(db).some((c) => c.id === GROUP)).toBe(false);
        backend.failing.clear();
        const retry = await syncChats(db, backend);
        expect(retry.added).toBe(3);
        expect(listConversations(db).some((c) => c.id === GROUP)).toBe(true);
      } finally {
        db.close();
      }
    });

    await it('stops asking an account the network rate-limited, and writes what already arrived', async () => {
      const backend = new FakeChatBackend();
      for (let n = 1; n <= 5; n++) {
        const id = String(500 + n);
        backend.addChat({ remoteId: id, kind: 'direct', title: `Chat ${n}`, members: [BEN] });
        for (let seq = 1; seq <= 3; seq++) backend.post(id, chatMessage(id, seq, BEN, `m${seq}`));
      }
      // All five chats end at seq 3, so the listing order is the insertion order: two go through,
      // the third is where Telegram says wait.
      backend.rateLimitAtCall = 3;
      backend.rateLimitRetryAfterMs = 42_000;
      const db = freshDb();
      try {
        const result = await syncChats(db, backend);
        // No fetchHistory beyond the one that failed — not for chat 4 or 5 either. The failed
        // call is still recorded, so the count says exactly how far the run got.
        expect(backend.calls.length).toBe(3);
        expect(result.accounts[0].rateLimited?.retryAfterMs).toBe(42_000);
        expect(result.accounts[0].chatErrorKinds['rate-limited']).toBe(1);
        expect(result.accounts[0].chatErrorKinds.other).toBe(0);
        expect(result.accounts[0].error).toBe(null);
        expect(result.failed).toBe(false);
        // What arrived before the wait is written; the rest waits for the next run.
        expect(result.added).toBe(6);
        expect(listConversations(db).length).toBe(2);
        // The written chats keep a valid cursor, so the next run carries on instead of restarting.
        backend.rateLimitAtCall = 0;
        const next = await syncChats(db, backend);
        expect(next.added).toBe(9);
        expect(next.accounts[0].rateLimited).toBe(null);
        expect(listConversations(db).length).toBe(5);
      } finally {
        db.close();
      }
    });

    await it('reports a rate limit while listing chats without failing the account', async () => {
      const backend = telegramFixture();
      backend.listChatsError = new ChatRateLimitedError(15_000);
      const db = freshDb();
      try {
        const result = await syncChats(db, backend);
        expect(result.accounts[0].rateLimited?.retryAfterMs).toBe(15_000);
        expect(result.accounts[0].error).toBe(null);
        expect(result.failed).toBe(false);
        expect(result.added).toBe(0);
        expect(listConversations(db).length).toBe(0);
      } finally {
        db.close();
      }
    });

    await it('reports an account that cannot connect, without throwing', async () => {
      const backend = telegramFixture();
      backend.connectError = new Error('session revoked');
      const db = freshDb();
      try {
        const result = await syncChats(db, backend);
        expect(result.failed).toBe(true);
        expect(result.accounts[0].error).toBe('session revoked');
      } finally {
        db.close();
      }
    });

    await it('closes the session after every run', async () => {
      const backend = telegramFixture();
      const db = freshDb();
      try {
        await syncChats(db, backend);
        await syncChats(db, backend);
        expect(backend.closed).toBe(2);
      } finally {
        db.close();
      }
    });

    await it('counts the chat run towards the index freshness', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture(), { now: AT('2026-08-06T12:00:00Z') });
        expect(syncStatus(db, 24, new Date('2026-08-06T13:00:00Z')).newestSync).toBe(
          '2026-08-06T12:00:00.000Z',
        );
      } finally {
        db.close();
      }
    });

    await it('writes a full default run in few executions (5 000 messages)', async () => {
      // The per-process execution budget (gjsify#1838) breaks every SELECT after ~16 000 run()s.
      // One statement per message would spend 5 000 here and fail the reads below on GJS.
      const backend = new FakeChatBackend();
      for (let chat = 0; chat < 25; chat++) {
        const id = String(2000 + chat);
        backend.addChat({ remoteId: id, kind: 'direct', title: `Chat ${chat}`, members: [BEN] });
        for (let seq = 1; seq <= 200; seq++) backend.post(id, chatMessage(id, seq, BEN, `Nachricht ${seq}`));
      }
      const db = freshDb();
      try {
        const result = await syncChats(db, backend);
        expect(result.added).toBe(5000);
        rebuildConversations(db);
        expect(count(db, 'SELECT COUNT(*) AS n FROM conversation_messages')).toBe(5000);
        expect(listConversations(db, { limit: 100 }).length).toBe(25);
      } finally {
        db.close();
      }
    });
  });

  await describe('chats in the conversation view', async () => {
    await it('turns a peer whose phone is in the address book into that contact', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        rebuildConversations(db, { contacts: CONTACTS });
        const direct = listConversations(db).find((c) => c.id === DIRECT);
        const anna = direct?.participants[0];
        expect(anna?.contactUid).toBe('contact-anna');
        expect(anna?.displayName).toBe('Anna E.');
        expect(anna?.addresses.map((a) => `${a.kind}:${a.value}`).sort()).toEqualArray([
          'email:anna@example.org',
          'phone:+491510000000',
          'telegram:1001',
          'telegram:anna_example',
        ]);
        const first = getConversation(db, DIRECT)?.messages[0];
        expect(first?.classificationReason).toBe('known-contact');
        expect(first?.senderId).toBe(anna?.id ?? 'missing');
        // A stranger in a group is a person, not held back like an unknown mail sender.
        const ben = getConversation(db, GROUP)?.messages.find((m) => m.senderName === 'Ben Example');
        expect(ben?.classification).toBe('conversational');
        expect(ben?.classificationReason).toBe('chat-member');
      } finally {
        db.close();
      }
    });

    await it('finds a contact who keeps the number without country code', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        rebuildConversations(db, { contacts: [{ ...CONTACTS[0]!, phones: ['0151 0000000'] }] });
        const anna = listConversations(db).find((c) => c.id === DIRECT)?.participants[0];
        expect(anna?.contactUid).toBe('contact-anna');
        expect(anna?.displayName).toBe('Anna E.');
      } finally {
        db.close();
      }
    });

    await it('links new messages of known people without a rebuild, and as a rebuild would', async () => {
      const linked = freshDb();
      const rebuilt = freshDb();
      const derived = (db: ReturnType<typeof freshDb>) =>
        [
          'SELECT id, sender_participant_id, classification, classification_reason FROM conversation_messages ORDER BY id',
          'SELECT * FROM conversation_participants ORDER BY conversation_id, participant_id',
          'SELECT * FROM participants ORDER BY id',
          'SELECT * FROM participant_addresses ORDER BY kind, value',
          'SELECT * FROM chat_peer_links ORDER BY backend, account_id, peer_id',
        ].map((sql) => JSON.stringify(db.prepare(sql).all()));
      try {
        for (const db of [linked, rebuilt]) {
          const backend = telegramFixture();
          const mail = new FakeBackend();
          mail.put('INBOX', [
            message(1, 'Hallo', 'Mail-Text', { from: [{ name: 'Anna', email: 'anna@example.org' }] }),
          ]);
          await syncIndex(db, mail);
          await syncChats(db, backend);
          rebuildConversations(db, { contacts: CONTACTS });
          const key = chatPeersKey(db);
          backend.post('1001', chatMessage('1001', 90, ANNA, 'one more'));
          backend.post('-4001', chatMessage('-4001', 91, BEN, 'and one here'));
          await syncChats(db, backend);
          const unlinked = 'sender_peer_id IS NOT NULL AND sender_participant_id IS NULL';
          expect(count(db, `SELECT count(*) AS n FROM conversation_messages WHERE ${unlinked}`)).toBe(2);
          expect(chatPeersKey(db)).toBe(key);
        }
        relinkChats(linked);
        rebuildConversations(rebuilt, { contacts: CONTACTS });
        expect(derived(linked)).toStrictEqual(derived(rebuilt));
        const newest = getConversation(linked, DIRECT)?.messages.at(-1);
        expect(newest?.classificationReason).toBe('known-contact');
      } finally {
        linked.close();
        rebuilt.close();
      }
    });

    await it('rebuilds in full only when the people in the chats changed', async () => {
      const db = freshDb();
      let full = 0;
      const { afterChats: rebuild } = createRebuilds(async (index) => {
        full++;
        return { ...rebuildConversations(index), contacts: null };
      });
      try {
        const backend = telegramFixture();
        await syncChats(db, backend);
        expect((await rebuild(db)) !== null).toBe(true);
        backend.post('1001', chatMessage('1001', 90, ANNA, 'one more'));
        await syncChats(db, backend);
        expect(await rebuild(db)).toBe(null);
        expect(full).toBe(1);
        const renamed = { ...BEN, displayName: 'Ben Renamed' };
        backend.post('-4001', chatMessage('-4001', 92, renamed, 'new name'));
        await syncChats(db, backend);
        expect((await rebuild(db)) !== null).toBe(true);
        expect(full).toBe(2);
        const dora = { ...BEN, remoteId: '1009', displayName: 'Dora Example', addresses: [] };
        backend.post('-4001', chatMessage('-4001', 93, dora, 'hello'));
        await syncChats(db, backend);
        expect((await rebuild(db)) !== null).toBe(true);
        expect(await rebuild(db)).toBe(null);
        expect(full).toBe(3);
      } finally {
        db.close();
      }
    });

    await it('re-links on the next rebuild when a contact is added later', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        rebuildConversations(db);
        let first = getConversation(db, DIRECT)?.messages[0];
        expect(first?.classificationReason).toBe('chat-member');
        rebuildConversations(db, { contacts: CONTACTS });
        first = getConversation(db, DIRECT)?.messages[0];
        expect(first?.classificationReason).toBe('known-contact');
        const participant = listConversations(db).find((c) => c.id === DIRECT)?.participants[0];
        expect(participant?.contactUid).toBe('contact-anna');
      } finally {
        db.close();
      }
    });

    await it('marks channels and bots automated, so people-only hides a channel', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        rebuildConversations(db, { contacts: CONTACTS });
        const channel = listConversations(db).find((c) => c.id === CHANNEL);
        expect(channel?.classification).toBe('automated');
        expect(channel?.classificationReason).toBe('broadcast');
        const bot = getConversation(db, GROUP)?.messages.find((m) => m.senderName === 'Helper Bot');
        expect(bot?.classification).toBe('automated');
        expect(bot?.classificationReason).toBe('bot');
        const people = listConversations(db, { peopleOnly: true }).map((c) => c.id);
        expect(people.includes(CHANNEL)).toBe(false);
        expect(people.includes(DIRECT)).toBe(true);
        expect(people.includes(GROUP)).toBe(true);
      } finally {
        db.close();
      }
    });

    await it('carries reply ids for chat rows and leaves mail rows as they were', async () => {
      const db = freshDb();
      try {
        const mail = new FakeBackend();
        mail.put('INBOX', [
          message(1, 'Hallo', 'Mail-Text', { from: [{ name: 'Anna', email: 'anna@example.org' }] }),
        ]);
        await syncIndex(db, mail);
        await syncChats(db, telegramFixture());
        rebuildConversations(db, { contacts: CONTACTS });
        const reply = getConversation(db, GROUP)?.messages.find((m) => m.senderName === 'Anna Example');
        expect(reply?.replyToRemoteId).toBe('-4001/10');
        const mailConv = listConversations(db, { backend: 'mail' })[0];
        const mailMessage = getConversation(db, mailConv.id, { includeBodies: true })?.messages[0];
        expect(mailMessage?.presentation).toBe('document');
        expect('replyToRemoteId' in (mailMessage ?? {})).toBe(false);
        expect(mailMessage?.bodyText).toBe('Mail-Text');
      } finally {
        db.close();
      }
    });

    await it('stores the reply id a network gives and reads it back', async () => {
      const db = freshDb();
      try {
        const backend = telegramFixture();
        backend.post('1001', chatMessage('1001', 4, BEN, 'Antwort', { replyToClientId: 'origin-2' }));
        await syncChats(db, backend);
        rebuildConversations(db, { contacts: CONTACTS });
        const messages = getConversation(db, DIRECT)?.messages ?? [];
        expect(messages.find((m) => m.ref.remoteId === '1001/4')?.replyToClientId).toBe('origin-2');
        expect(messages.find((m) => m.ref.remoteId === '1001/1')?.replyToClientId ?? null).toBe(null);
      } finally {
        db.close();
      }
    });

    await it('mail and chat meet at the address book: one participant for Anna', async () => {
      const db = freshDb();
      try {
        const mail = new FakeBackend();
        mail.put('INBOX', [
          message(1, 'Hallo', 'Mail-Text', { from: [{ name: 'Anna', email: 'anna@example.org' }] }),
        ]);
        await syncIndex(db, mail);
        await syncChats(db, telegramFixture());
        rebuildConversations(db, { contacts: CONTACTS });
        const all = listConversations(db);
        const annaIds = new Set(
          all.flatMap((c) => c.participants.filter((p) => p.contactUid === 'contact-anna').map((p) => p.id)),
        );
        expect(annaIds.size).toBe(1);
        const backends = new Set(
          all.filter((c) => c.participants.some((p) => annaIds.has(p.id))).map((c) => c.backend),
        );
        expect([...backends].sort()).toEqualArray(['mail', 'telegram']);
      } finally {
        db.close();
      }
    });

    await it('survives the mail rebuild: rebuilding twice keeps every chat and its links', async () => {
      const db = freshDb();
      try {
        await syncChats(db, telegramFixture());
        rebuildConversations(db, { contacts: CONTACTS });
        const before = listConversations(db).map(
          (c) => `${c.id}:${c.participants.map((p) => p.id).join(',')}`,
        );
        rebuildConversations(db, { contacts: CONTACTS });
        const after = listConversations(db).map(
          (c) => `${c.id}:${c.participants.map((p) => p.id).join(',')}`,
        );
        expect(after.sort()).toEqualArray(before.sort());
        expect(after.length).toBe(3);
      } finally {
        db.close();
      }
    });

    await it('a full scan of a chat with new messages walks forward instead of skipping a gap', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post('1002', chatMessage('1002', 1, BEN, 'eins'));
      const db = freshDb();
      try {
        await syncChats(db, backend, { historyDepth: 5 });
        for (let seq = 2; seq <= 20; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
        await syncChats(db, backend, { historyDepth: 5, fullScan: true });
        const id = chatConversationId('telegram', ACCOUNT, '1002');
        expect(getConversation(db, id)?.messages.length).toBe(20);
      } finally {
        db.close();
      }
    });

    await it('a message deleted on the server survives an incremental run, not a full scan', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      for (let seq = 1; seq <= 10; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
      const db = freshDb();
      const id = chatConversationId('telegram', ACCOUNT, '1002');
      const seqs = () => (getConversation(db, id)?.messages ?? []).map((m) => m.ref.remoteId).join(' ');
      try {
        await syncChats(db, backend, { historyDepth: 10 });
        const chat = backend.chats.get('1002');
        if (!chat) throw new Error('fixture chat missing');
        // Deleted on the phone: #3 inside the chat, #10 its newest message.
        chat.messages = chat.messages.filter((m) => m.seq !== 3 && m.seq !== 10);
        await syncChats(db, backend);
        expect(getConversation(db, id)?.messages.length).toBe(10);
        // The full scan's window of 4 covers #6–#9 and everything above: #10 goes, #3 is
        // outside the window and so not proven deleted — it stays until a window covers it.
        const scan = await syncChats(db, backend, { historyDepth: 4, fullScan: true });
        expect(scan.removed).toBe(1);
        expect(seqs()).toBe('1002/1 1002/2 1002/3 1002/4 1002/5 1002/6 1002/7 1002/8 1002/9');
        const deep = await syncChats(db, backend, { historyDepth: 50, fullScan: true });
        expect(deep.removed).toBe(1);
        expect(seqs().includes('1002/3')).toBe(false);
        expect(listConversations(db).find((c) => c.id === id)?.messageCount).toBe(8);
      } finally {
        db.close();
      }
    });

    await it('a full scan probes below the window, bounded, and the sweep rotates', async () => {
      const backend = new FakeChatBackend();
      backend.canProbe = true;
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      for (let seq = 1; seq <= 30; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
      const db = freshDb();
      const id = chatConversationId('telegram', ACCOUNT, '1002');
      // Exact ids, not a joined string: `1002/20` contains `1002/2` as a substring.
      const ids = () => (getConversation(db, id)?.messages ?? []).map((m) => m.ref.remoteId);
      try {
        await syncChats(db, backend, { historyDepth: 30 });
        expect(getConversation(db, id)?.messages.length).toBe(30);
        const chat = backend.chats.get('1002');
        if (!chat) throw new Error('fixture chat missing');
        // #2 is near the chat's bottom, #25 inside the window a full scan re-reads.
        chat.messages = chat.messages.filter((m) => m.seq !== 2 && m.seq !== 25);

        // The window of 10 covers #21 and up, so `deletedBy` proves #25 gone. #2 is far below
        // it: only the probe can reach it, and the first sweep starts at the OLDEST stored id.
        backend.probeCalls.length = 0;
        const first = await syncChats(db, backend, { historyDepth: 10, fullScan: true, probeDepth: 5 });
        expect(first.removed).toBe(2);
        expect(backend.probeCalls).toEqualArray(['1002:1002/1,1002/2,1002/3,1002/4,1002/5']);
        expect(ids().includes('1002/2')).toBe(false);
        expect(ids().includes('1002/25')).toBe(false);
        expect(ids().length).toBe(28);

        // The next full scan asks the NEXT slice, not the same one again.
        backend.probeCalls.length = 0;
        const second = await syncChats(db, backend, { historyDepth: 10, fullScan: true, probeDepth: 5 });
        expect(second.removed).toBe(0);
        expect(backend.probeCalls).toEqualArray(['1002:1002/6,1002/7,1002/8,1002/9,1002/10']);

        // Walked to the end of the candidates (#11–#20 is the last slice below the window),
        // the sweep resets and starts again at the bottom.
        await syncChats(db, backend, { historyDepth: 10, fullScan: true, probeDepth: 5 });
        await syncChats(db, backend, { historyDepth: 10, fullScan: true, probeDepth: 5 });
        backend.probeCalls.length = 0;
        await syncChats(db, backend, { historyDepth: 10, fullScan: true, probeDepth: 5 });
        expect(backend.probeCalls).toEqualArray(['1002:1002/1,1002/3,1002/4,1002/5,1002/6']);
      } finally {
        db.close();
      }
    });

    await it('an incremental run never probes, and a failing probe removes nothing', async () => {
      const backend = new FakeChatBackend();
      backend.canProbe = true;
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      for (let seq = 1; seq <= 20; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
      const db = freshDb();
      const id = chatConversationId('telegram', ACCOUNT, '1002');
      try {
        await syncChats(db, backend, { historyDepth: 20 });
        const chat = backend.chats.get('1002');
        if (!chat) throw new Error('fixture chat missing');
        chat.messages = chat.messages.filter((m) => m.seq !== 2);

        // An incremental run costs nothing new: it cannot tell a deleted message from one that
        // was never fetched, so it does not ask.
        await syncChats(db, backend);
        expect(backend.probeCalls.length).toBe(0);
        expect(getConversation(db, id)?.messages.length).toBe(20);

        // A probe that fails says nothing about the ids it was asked: no message is removed,
        // and the cursor stays put, so the next run asks the same slice again.
        backend.probeFailing.add('1002');
        const failed = await syncChats(db, backend, { historyDepth: 5, fullScan: true, probeDepth: 4 });
        expect(failed.removed).toBe(0);
        expect(getConversation(db, id)?.messages.length).toBe(20);
        expect(backend.probeCalls).toEqualArray(['1002:1002/1,1002/2,1002/3,1002/4']);

        backend.probeFailing.delete('1002');
        backend.probeCalls.length = 0;
        const ok = await syncChats(db, backend, { historyDepth: 5, fullScan: true, probeDepth: 4 });
        expect(backend.probeCalls).toEqualArray(['1002:1002/1,1002/2,1002/3,1002/4']);
        expect(ok.removed).toBe(1);
        expect(getConversation(db, id)?.messages.length).toBe(19);
      } finally {
        db.close();
      }
    });

    await it('a network that cannot be asked by id keeps the window-only behaviour', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      for (let seq = 1; seq <= 20; seq++) backend.post('1002', chatMessage('1002', seq, BEN, `m${seq}`));
      const db = freshDb();
      const id = chatConversationId('telegram', ACCOUNT, '1002');
      try {
        await syncChats(db, backend, { historyDepth: 20 });
        const chat = backend.chats.get('1002');
        if (!chat) throw new Error('fixture chat missing');
        chat.messages = chat.messages.filter((m) => m.seq !== 2);
        const scan = await syncChats(db, backend, { historyDepth: 5, fullScan: true });
        expect(backend.probeCalls.length).toBe(0);
        expect(scan.removed).toBe(0);
        expect(getConversation(db, id)?.messages.length).toBe(20);
      } finally {
        db.close();
      }
    });

    await it('a full scan removes a chat that left the list, with its messages', async () => {
      const backend = telegramFixture();
      const db = freshDb();
      try {
        await syncChats(db, backend);
        backend.chats.delete('-4001');
        await syncChats(db, backend);
        expect(listConversations(db).some((c) => c.id === GROUP)).toBe(true);
        const scan = await syncChats(db, backend, { fullScan: true });
        expect(scan.removed).toBe(1);
        expect(listConversations(db).some((c) => c.id === GROUP)).toBe(false);
        expect(
          count(db, 'SELECT COUNT(*) AS n FROM conversation_messages WHERE conversation_id = ?', GROUP),
        ).toBe(0);
        expect(count(db, 'SELECT COUNT(*) AS n FROM chat_cursors WHERE conversation_id = ?', GROUP)).toBe(0);
      } finally {
        db.close();
      }
    });

    await it('deletedBy proves deletions only inside the range a page covered', async () => {
      const stored = [1, 2, 3, 4, 5].map((seq) => ({ id: `m${seq}`, seq }));
      const msg = (seq: number) => chatMessage('1', seq, BEN, 'x');
      const base = { exhausted: true, reachedStart: false };
      // Window #3–#5 (newest): #4 missing, #1/#2 are outside it.
      expect(
        deletedBy({ ...base, messages: [msg(3), msg(5)], lowestSeq: 3, highestSeq: 5 }, stored),
      ).toEqualArray(['m4']);
      // An empty page that did not reach the start proves nothing.
      expect(deletedBy({ ...base, messages: [], lowestSeq: null, highestSeq: null }, stored).length).toBe(0);
      // An empty page that reached the start: the chat is empty.
      expect(
        deletedBy({ ...base, reachedStart: true, messages: [], lowestSeq: null, highestSeq: null }, stored)
          .length,
      ).toBe(5);
    });

    await it('an edited message re-fetched by a full scan replaces its row', async () => {
      const backend = telegramFixture();
      const db = freshDb();
      try {
        await syncChats(db, backend);
        const chat = backend.chats.get('1001');
        if (!chat) throw new Error('fixture chat missing');
        chat.messages[0] = {
          ...chat.messages[0],
          text: 'Kommst du am Sonntag?',
          editedAt: '2026-08-01T11:00:00.000Z',
        };
        await syncChats(db, backend, { fullScan: true });
        const first = getConversation(db, DIRECT, { includeBodies: true })?.messages[0];
        expect(first?.bodyText).toBe('Kommst du am Sonntag?');
        expect(first?.editedAt).toBe('2026-08-01T11:00:00.000Z');
        expect(getConversation(db, DIRECT)?.messages.length).toBe(3);
      } finally {
        db.close();
      }
    });
  });

  await describe('mentions', async () => {
    await it('are stored with the message, survive a re-read, and an edit without them clears them', async () => {
      const backend = telegramFixture();
      const db = freshDb();
      try {
        await syncChats(db, backend);
        const chat = backend.chats.get('1001');
        if (!chat) throw new Error('fixture chat missing');
        chat.messages[0] = {
          ...chat.messages[0],
          text: 'Hallo Anna!',
          mentions: [{ start: 6, end: 10, userId: '77' }],
        };
        await syncChats(db, backend, { fullScan: true });
        const stored = getConversation(db, DIRECT, { includeBodies: true })?.messages[0];
        expect(stored?.bodyText).toBe('Hallo Anna!');
        expect(stored?.mentions).toStrictEqual([{ start: 6, end: 10, userId: '77' }]);
        // A message that never had mentions reads as before.
        expect(getConversation(db, DIRECT, { includeBodies: true })?.messages[1]?.mentions).toBe(undefined);

        chat.messages[0] = { ...chat.messages[0], text: 'Hallo!', mentions: undefined };
        await syncChats(db, backend, { fullScan: true });
        expect(getConversation(db, DIRECT, { includeBodies: true })?.messages[0]?.mentions).toBe(undefined);
      } finally {
        db.close();
      }
    });
  });

  await describe('the local echo of a sent message', async () => {
    /** Send a message locally, then let the archive echo it back under the same client id. */
    async function sendThenSync(archivedText: string | null) {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      const db = freshDb();
      recordSentChatMessage(db, {
        backend: 'telegram',
        account: { id: ACCOUNT, identity: '@me_example', provider: 'Telegram' },
        chatRemoteId: '1002',
        clientId: 'oid-7',
        text: 'nur lokal bekannt',
        sentAt: '2026-08-01T10:00:00.000Z',
      });
      backend.post('1002', chatMessage('1002', 1, 'me', archivedText, { clientId: 'oid-7' }));
      await syncChats(db, backend);
      return { db, conversationId: chatConversationId('telegram', ACCOUNT, '1002') };
    }

    await it('keeps its text when the archive copy has none — an encrypted message', async () => {
      const { db, conversationId } = await sendThenSync(null);
      try {
        const messages = getConversation(db, conversationId, { includeBodies: true })?.messages ?? [];
        expect(messages.length).toBe(1);
        expect(messages[0].ref.remoteId).toBe('1002/1');
        expect(messages[0].bodyText).toBe('nur lokal bekannt');
      } finally {
        db.close();
      }
    });

    await it('files the peer of a chat opened by a send under its own network kind', async () => {
      const db = freshDb();
      try {
        const { conversationId } = recordSentChatMessage(db, {
          backend: 'telegram',
          account: { id: ACCOUNT, identity: '@me_example', provider: 'Telegram' },
          chatRemoteId: '1003',
          clientId: 'oid-9',
          text: 'erste Nachricht',
          sentAt: '2026-08-01T10:00:00.000Z',
        });
        rebuildConversations(db);
        const conversation = listConversations(db).find((c) => c.id === conversationId);
        expect(conversation?.participants.length).toBe(1);
        expect(conversation?.participants[0].addresses.map((a) => a.kind)).toStrictEqual(['telegram']);
      } finally {
        db.close();
      }
    });

    await it('leads a bubble that still names the echo to the delivered message', async () => {
      const { db } = await sendThenSync('gesendet');
      try {
        const echo = { backend: 'telegram', accountId: ACCOUNT, remoteId: 'local:oid-7' };
        expect(currentRef(db, echo).remoteId).toBe('1002/1');
        const unknown = { ...echo, remoteId: 'local:oid-8' };
        expect(currentRef(db, unknown).remoteId).toBe('local:oid-8');
        expect(currentRef(db, { ...echo, remoteId: '1002/1' }).remoteId).toBe('1002/1');
        // Another sender may pick any client id: only the person's own message can stand for an echo.
        db.exec('UPDATE conversation_messages SET from_self = 0');
        expect(currentRef(db, echo).remoteId).toBe('local:oid-7');
      } finally {
        db.close();
      }
    });

    await it('stores the files of a sent message, so the chat can show them', async () => {
      const db = freshDb();
      try {
        const { messageId, conversationId } = recordSentChatMessage(db, {
          backend: 'signal',
          account: { id: ACCOUNT, identity: 'me', provider: 'Signal' },
          chatRemoteId: '1002',
          clientId: 'oid-8',
          text: 'Foto',
          sentAt: '2026-08-01T10:00:00.000Z',
          attachments: [
            {
              filename: 'bild.png',
              mimeType: 'image/png',
              size: 500,
              kind: 'image',
              width: null,
              height: null,
              durationMs: null,
              handle: JSON.stringify({ cdnNumber: 3 }),
            },
          ],
        });
        const message = getConversation(db, conversationId)?.messages[0];
        expect(message?.hasAttachments).toBe(true);
        const attachments = loadAttachments(db, message!.ref);
        expect(attachments.length).toBe(1);
        expect(attachments[0].kind).toBe('image');
        expect(attachments[0].fetchable).toBe(true);
        expect(messageId.length > 0).toBe(true);
      } finally {
        db.close();
      }
    });

    await it("yields to the archive's own text when there is one", async () => {
      const { db, conversationId } = await sendThenSync('wie der Server es kennt');
      try {
        const messages = getConversation(db, conversationId, { includeBodies: true })?.messages ?? [];
        expect(messages.length).toBe(1);
        expect(messages[0].bodyText).toBe('wie der Server es kennt');
      } finally {
        db.close();
      }
    });
  });

  await describe('chat attachments (ADR 0010)', async () => {
    function photo(filename: string): ChatAttachment {
      return {
        filename,
        mimeType: 'image/jpeg',
        size: 1234,
        kind: 'image',
        width: 100,
        height: 100,
        durationMs: null,
        handle: JSON.stringify({ fileId: filename }),
      };
    }

    await it('writes attachment rows with the message and reads them back', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post(
        '1002',
        chatMessage('1002', 1, BEN, 'look', {
          hasAttachments: true,
          attachments: [photo('a.jpg'), photo('b.jpg')],
        }),
      );
      const db = freshDb();
      try {
        await syncChats(db, backend);
        const message = getConversation(db, chatConversationId('telegram', ACCOUNT, '1002'))?.messages[0];
        expect(message?.hasAttachments).toBe(true);
        expect(message?.ref.backend).toBe('telegram');
        const attachments = loadAttachments(db, message!.ref);
        expect(attachments.length).toBe(2);
        expect(attachments.map((a) => a.filename)).toEqualArray(['a.jpg', 'b.jpg']);
        expect(attachments.map((a) => a.kind)).toEqualArray(['image', 'image']);
        expect(attachments[0].index).toBe(0);
        expect(attachments[1].index).toBe(1);
        expect(attachments.every((a) => a.fetchable)).toBe(true);
        expect('handle' in attachments[0]).toBe(false);
        expect(loadAttachmentHandle(db, message!.ref, 0)).toBe(JSON.stringify({ fileId: 'a.jpg' }));
        expect(loadAttachmentHandle(db, message!.ref, 1)).toBe(JSON.stringify({ fileId: 'b.jpg' }));
      } finally {
        db.close();
      }
    });

    await it('sets has_attachments when the backend says so even without descriptors', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post('1002', chatMessage('1002', 1, BEN, 'look', { hasAttachments: true }));
      const db = freshDb();
      try {
        await syncChats(db, backend);
        const message = getConversation(db, chatConversationId('telegram', ACCOUNT, '1002'))?.messages[0];
        expect(message?.hasAttachments).toBe(true);
        expect(loadAttachments(db, message!.ref)).toStrictEqual([]);
      } finally {
        db.close();
      }
    });

    await it('deduplicates attachment rows on re-sync', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post(
        '1002',
        chatMessage('1002', 1, BEN, 'look', {
          hasAttachments: true,
          attachments: [photo('a.jpg')],
        }),
      );
      const db = freshDb();
      try {
        await syncChats(db, backend);
        await syncChats(db, backend, { fullScan: true });
        const message = getConversation(db, chatConversationId('telegram', ACCOUNT, '1002'))?.messages[0];
        const rows = db
          .prepare('SELECT COUNT(*) AS n FROM message_attachments WHERE message_id = ?')
          .get(message!.id) as { n?: number };
        expect(Number(rows.n)).toBe(1);
      } finally {
        db.close();
      }
    });

    await it('removes the attachment rows of a chat that left the list', async () => {
      const backend = new FakeChatBackend();
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post(
        '1002',
        chatMessage('1002', 1, BEN, 'look', {
          hasAttachments: true,
          attachments: [photo('a.jpg')],
        }),
      );
      const db = freshDb();
      const id = chatConversationId('telegram', ACCOUNT, '1002');
      try {
        await syncChats(db, backend);
        const message = getConversation(db, id)?.messages[0];
        expect(loadAttachments(db, message!.ref).length).toBe(1);
        backend.chats.delete('1002');
        await syncChats(db, backend, { fullScan: true });
        expect(
          count(db, 'SELECT COUNT(*) AS n FROM conversation_messages WHERE conversation_id = ?', id),
        ).toBe(0);
        expect(
          count(db, 'SELECT COUNT(*) AS n FROM message_attachments WHERE message_id = ?', message!.id),
        ).toBe(0);
      } finally {
        db.close();
      }
    });

    await it('removes attachment rows when a message is deleted on the server', async () => {
      const backend = new FakeChatBackend();
      backend.canProbe = true;
      backend.addChat({ remoteId: '1002', kind: 'direct', title: 'Ben', members: [BEN] });
      backend.post(
        '1002',
        chatMessage('1002', 1, BEN, 'look', {
          hasAttachments: true,
          attachments: [photo('a.jpg')],
        }),
      );
      const db = freshDb();
      const id = chatConversationId('telegram', ACCOUNT, '1002');
      try {
        await syncChats(db, backend);
        const message = getConversation(db, id)?.messages[0];
        expect(loadAttachments(db, message!.ref).length).toBe(1);
        backend.chats.get('1002')!.messages = [];
        await syncChats(db, backend, { fullScan: true, probeDepth: 5 });
        expect(getConversation(db, id)?.messages.length).toBe(0);
        expect(
          count(db, 'SELECT COUNT(*) AS n FROM message_attachments WHERE message_id = ?', message!.id),
        ).toBe(0);
      } finally {
        db.close();
      }
    });
  });

  // A followed account is ONE device with ONE crypto store and ONE to-device stream (ADR 0002 §4):
  // a `sync` that connected anyway would acknowledge half the room keys. Matrix and XMPP are the
  // two backends the daemon follows; the rule is the same for both.
  for (const network of ['matrix', 'xmpp']) {
    await describe(`syncChats under the receive lease (${network})`, async () => {
      const NOW = new Date('2026-11-03T10:00:00.000Z');
      const clock =
        (ms = 0) =>
        () =>
          new Date(NOW.getTime() + ms);
      const named = () => {
        const backend = telegramFixture();
        Object.defineProperty(backend, 'manifest', {
          value: { ...backend.manifest, name: network },
        });
        let connects = 0;
        const connect = backend.connect.bind(backend);
        backend.connect = async (accountId: string): Promise<ChatSession> => {
          connects++;
          return connect(accountId);
        };
        return { backend, connects: () => connects };
      };

      await it('stands down for a live foreign lease, reports who, and never connects', async () => {
        const db = freshDb();
        try {
          const { backend, connects } = named();
          takeReceiveLease(db, network, 'telegram-42', 'daemon-1', NOW);
          const result = await syncChats(db, backend, { now: clock(1000), lease: { holder: 'sync-1' } });
          expect(connects()).toBe(0);
          expect(result.accounts[0].heldBy).toBe('daemon-1');
          expect(result.accounts[0].error).toBe(null);
          expect(result.errors).toBe(0);
          expect(result.failed).toBe(false);
          expect(result.added).toBe(0);
          expect(count(db, 'SELECT COUNT(*) AS n FROM accounts')).toBe(0);
        } finally {
          db.close();
        }
      });

      await it('goes ahead when the lease is absent, and gives it back afterwards', async () => {
        const db = freshDb();
        try {
          const { backend, connects } = named();
          const result = await syncChats(db, backend, { now: clock(), lease: { holder: 'sync-1' } });
          expect(connects()).toBe(1);
          expect(result.accounts[0].heldBy).toBe(undefined);
          expect(result.added).toBe(7);
          expect(count(db, 'SELECT COUNT(*) AS n FROM receive_leases')).toBe(0);
        } finally {
          db.close();
        }
      });

      await it('is not blocked by a stale lease', async () => {
        const db = freshDb();
        try {
          const { backend, connects } = named();
          takeReceiveLease(db, network, 'telegram-42', 'dead-daemon', NOW, 30_000);
          // Three missed heartbeats of the holder's own interval and a little more.
          const result = await syncChats(db, backend, {
            now: clock(3 * 30_000 + 1000),
            lease: { holder: 'sync-1' },
          });
          expect(connects()).toBe(1);
          expect(result.accounts[0].heldBy).toBe(undefined);
          expect(result.added).toBe(7);
        } finally {
          db.close();
        }
      });

      await it('leaves the daemon its lease when it stood down', async () => {
        const db = freshDb();
        try {
          const { backend } = named();
          takeReceiveLease(db, network, 'telegram-42', 'daemon-1', NOW);
          await syncChats(db, backend, { now: clock(1000), lease: { holder: 'sync-1' } });
          expect(releaseReceiveLease(db, network, 'telegram-42', 'daemon-1')).toBe(true);
        } finally {
          db.close();
        }
      });

      await it('takes no lease when the caller passes none (the daemon catch-up holds its own)', async () => {
        const db = freshDb();
        try {
          const { backend, connects } = named();
          takeReceiveLease(db, network, 'telegram-42', 'daemon-1', NOW);
          await syncChats(db, backend, { now: clock(1000) });
          expect(connects()).toBe(1);
        } finally {
          db.close();
        }
      });
    });
  }
};
