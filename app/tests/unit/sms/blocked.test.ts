import { describe, expect, it } from '@gjsify/unit';

import {
  blockSender,
  chatConversationId,
  isBlocked,
  listBlockedSenders,
  listConversations,
  receiveDeliveries,
  setConversationBlocked,
  unblockSender,
  type ChangeRow,
} from '@curlew/store';
import {
  chatIdOf,
  SmsBackend,
  SmsPduType,
  SmsState,
  SMS_ACCOUNT_ID,
  type ModemPort,
  type ModemSms,
} from '@curlew/sms';
import { freshDb } from '../store/fixtures.ts';
import { newNoticeState, planNotices } from '../../../src/core/lib/message-notices.ts';

// Blocked senders: the text is stored, nothing announces it. All numbers and texts are synthetic.

const SINCE = new Date('2026-11-08T00:00:00Z');
const SHORT = '55555';

function modemWith(held: ModemSms[]): ModemPort {
  return {
    list: async () => [...held],
    onAdded: () => () => {},
    send: async () => null,
    dialingCode: async () => '+49',
    remove: async () => {},
    close: async () => {},
  };
}

function text(path: string, number: string, body: string, timestamp: string): ModemSms {
  return {
    path,
    state: SmsState.RECEIVED,
    pduType: SmsPduType.DELIVER,
    number,
    text: body,
    data: new Uint8Array(),
    timestamp,
  };
}

async function receive(db: ReturnType<typeof freshDb>, held: ModemSms[]): Promise<void> {
  const backend = new SmsBackend({ settings: {}, env: {}, secretsDir: '/nonexistent' }, async () =>
    modemWith(held),
  );
  await receiveDeliveries(db, backend, { mode: 'catch-up' });
}

function touched(conversationId: string): ChangeRow[] {
  return [
    {
      seq: 1,
      at: SINCE.toISOString(),
      kind: 'messages',
      backend: 'sms',
      accountId: SMS_ACCOUNT_ID,
      conversationId,
    },
  ];
}

export default async () => {
  await describe('blocked senders', async () => {
    await it('matches a number however it is written', async () => {
      expect(chatIdOf('55 555').chatRemoteId).toBe(chatIdOf(SHORT).chatRemoteId);
      expect(chatIdOf('+49 30 1234567').chatRemoteId).toBe(chatIdOf('+49301234567').chatRemoteId);
    });

    await it("stores a blocked sender's text and announces nothing; unblocking restores it", async () => {
      const db = freshDb();
      try {
        blockSender(db, 'sms', SMS_ACCOUNT_ID, chatIdOf('55 555').chatRemoteId);
        await receive(db, [text('/s/1', SHORT, 'win a prize', '2026-11-08T10:00:00+01')]);
        const id = chatConversationId('sms', SMS_ACCOUNT_ID, SHORT);
        const stored = db
          .prepare('SELECT body, seen FROM conversation_messages WHERE conversation_id = ?')
          .all(id) as Array<{
          body: string;
          seen: number;
        }>;
        expect(stored.length).toBe(1);
        expect(stored[0].body).toBe('win a prize');
        expect(Number(stored[0].seen)).toBe(1);
        expect(listConversations(db).find((c) => c.id === id)?.blocked).toBe(true);
        expect(planNotices(db, touched(id), 'preview', newNoticeState(SINCE)).length).toBe(0);

        unblockSender(db, 'sms', SMS_ACCOUNT_ID, SHORT);
        expect(isBlocked(db, 'sms', SMS_ACCOUNT_ID, SHORT)).toBe(false);
        await receive(db, [text('/s/2', SHORT, 'second text', '2026-11-08T11:00:00+01')]);
        const notices = planNotices(db, touched(id), 'preview', newNoticeState(SINCE));
        expect(notices.length).toBe(1);
        expect(notices[0].body).toBe('second text');
        expect(listConversations(db).find((c) => c.id === id)?.blocked).toBe(undefined);
      } finally {
        db.close();
      }
    });

    await it('blocks and unblocks through a conversation and lists the senders', async () => {
      const db = freshDb();
      try {
        await receive(db, [text('/s/1', '+49 30 1234567', 'hello', '2026-11-08T10:00:00+01')]);
        const id = chatConversationId('sms', SMS_ACCOUNT_ID, '+49301234567');
        expect(setConversationBlocked(db, id, true)).toBe(true);
        expect(
          listBlockedSenders(db)
            .map((b) => b.remoteId)
            .join(),
        ).toBe('+49301234567');
        expect(setConversationBlocked(db, id, false)).toBe(true);
        expect(listBlockedSenders(db).length).toBe(0);
        expect(setConversationBlocked(db, 'nope', true)).toBe(false);
      } finally {
        db.close();
      }
    });
  });
};
