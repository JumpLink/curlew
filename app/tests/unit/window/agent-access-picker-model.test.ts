import { describe, expect, it } from '@gjsify/unit';

import {
  chatsByScope,
  filterRows,
  pickRows,
  rulesForChat,
  scopeId,
} from '../../../src/window/agent-access-picker-model.ts';
import type { ListEntry } from '../../../src/window/conversation-list-model.ts';

// Synthetic people, accounts and addresses only.
const entry = (over: Partial<ListEntry> = {}): ListEntry => ({
  id: 'signal:signal-1:anna',
  conversationIds: ['signal:signal-1:anna'],
  title: 'Anna',
  backend: 'signal',
  accountId: 'signal-1',
  kind: 'direct',
  unread: 0,
  lastMessageAt: null,
  target: 'anna-aci',
  emailChat: false,
  room: null,
  members: [],
  personIds: ['p-anna'],
  manual: false,
  pin: null,
  people: [{ name: 'Anna', addresses: ['anna-aci', '+15550100'] }],
  ...over,
});

const onTelegram = entry({
  id: 'telegram:telegram-1:42',
  conversationIds: ['telegram:telegram-1:42'],
  title: 'Anna T.',
  backend: 'telegram',
  accountId: 'telegram-1',
  target: '42',
});
const anna = entry({ id: 'person:p-anna', target: null, members: [entry(), onTelegram] });
const group = entry({
  id: 'whatsapp:whatsapp-1:club',
  conversationIds: ['whatsapp:whatsapp-1:club'],
  title: 'Book club',
  backend: 'whatsapp',
  accountId: 'whatsapp-1',
  kind: 'group',
  target: 'club@g.us',
  people: [{ name: 'Ben', addresses: ['ben@s.whatsapp.net'] }],
});

const json = (value: unknown): string => JSON.stringify(value);

export default async () => {
  await describe('the chat picker for agent access', async () => {
    await it('offers one row per chat under the name of the person', async () => {
      const rows = pickRows([anna, group], new Map([['signal-1', '+15550199']]));
      expect(json(rows.map((row) => [row.title, row.subtitle]))).toBe(
        json([
          ['Anna', 'Signal · +15550199'],
          ['Anna', 'Telegram'],
          ['Book club', 'Group · WhatsApp'],
        ]),
      );
    });

    await it('leaves out the note to self and what no rule can name', async () => {
      const rows = pickRows(
        [
          entry({ self: true }),
          entry({ target: null }),
          entry({ backend: 'mail', kind: 'group', target: null }),
        ],
        new Map(),
      );
      expect(rows.length).toBe(0);
    });

    await it('finds a chat by name, by number and by a member, not by anything else', async () => {
      const rows = pickRows([anna, group], new Map());
      expect(filterRows(rows, 'anna').length).toBe(2);
      expect(filterRows(rows, '0100').length).toBe(2);
      expect(filterRows(rows, 'ben').map((row) => row.title)).toStrictEqual(['Book club']);
      expect(filterRows(rows, 'nobody').length).toBe(0);
      expect(filterRows(rows, ' ').length).toBe(3);
    });

    await it('writes one contact rule for a one-to-one chat', async () => {
      expect(json(rulesForChat(onTelegram, 'allow', 'ask'))).toBe(
        json([{ account: 'telegram-1', contact: '42', read: 'allow', write: 'ask' }]),
      );
      expect(json(rulesForChat(onTelegram, 'allow', 'unset'))).toBe(
        json([{ account: 'telegram-1', contact: '42', read: 'allow' }]),
      );
    });

    await it('covers every mail address of the person, because the thread asks for each', async () => {
      const mail = entry({
        backend: 'mail',
        accountId: 'mail-1',
        target: 'anna@example.org',
        mailAddresses: ['anna@example.org', 'anna@example.net'],
      });
      expect(json(rulesForChat(mail, 'allow', 'unset'))).toBe(
        json([
          { account: 'mail-1', contact: 'anna@example.org', read: 'allow' },
          { account: 'mail-1', contact: 'anna@example.net', read: 'allow' },
        ]),
      );
      const rule = {
        account: 'mail-1',
        contact: 'anna@example.org',
        write: 'unset',
        migrated: false,
      } as const;
      // One of two addresses is not the whole chat.
      expect(pickRows([mail], new Map(), [{ ...rule, read: 'allow' }])[0].modes).toBe(undefined);
    });

    await it('shows what the rules say about a chat now', async () => {
      const rules = [
        { account: 'whatsapp-1', conversation: group.id, read: 'allow', write: 'unset', migrated: false },
        { account: 'whatsapp-1', contact: 'club@g.us', read: 'unset', write: 'ask', migrated: false },
      ] as const;
      const [first, second] = pickRows([entry(), group], new Map(), rules);
      expect(first.modes).toBe(undefined);
      expect(json(second.modes)).toBe(json({ read: 'allow', write: 'ask' }));
    });

    await it('reads a group through one conversation rule, and lets nobody write by that', async () => {
      expect(json(rulesForChat(group, 'allow', 'unset'))).toBe(
        json([{ account: 'whatsapp-1', conversation: 'whatsapp:whatsapp-1:club', read: 'allow' }]),
      );
    });

    await it('adds a rule for the address of the group when sending is chosen', async () => {
      expect(json(rulesForChat(group, 'allow', 'allow'))).toBe(
        json([
          { account: 'whatsapp-1', conversation: 'whatsapp:whatsapp-1:club', read: 'allow' },
          { account: 'whatsapp-1', contact: 'club@g.us', read: 'allow', write: 'allow' },
        ]),
      );
    });

    await it('finds the chat behind a rule, for its name and picture', async () => {
      const chats = chatsByScope([anna, group]);
      const titleOf = (scope: Parameters<typeof scopeId>[0]) => chats.get(scopeId(scope))?.person.title;
      expect(titleOf({ account: 'telegram-1', contact: '42' })).toBe('Anna');
      expect(titleOf({ account: 'whatsapp-1', conversation: 'whatsapp:whatsapp-1:club' })).toBe('Book club');
      expect(titleOf({ account: 'whatsapp-1', contact: 'club@g.us' })).toBe('Book club');
      expect(titleOf({ account: 'signal-1', contact: '42' })).toBe(undefined);
    });
  });
};
