import { describe, expect, it } from '@gjsify/unit';
import type { ContactDTO } from '@curlew/protocol';

import type { ListEntry } from '../../../src/window/conversation-list-model.ts';
import {
  contactMatches,
  contactOfNumber,
  contactProtocols,
  contactSubtitle,
  draftEntry,
  emptyMessage,
  existingEntry,
  isNumberQuery,
  numberContact,
  offeredContacts,
  routeAccounts,
  SMS_ACCOUNT,
  smsRouteAccounts,
  withTypedNumber,
} from '../../../src/window/new-conversation-model.ts';
import { SMS_ACCOUNT_ID } from '@curlew/sms';

const row = (over: Partial<ListEntry> & { id: string }): ListEntry => ({
  conversationIds: [over.id],
  title: over.id,
  backend: 'xmpp',
  accountId: 'xmpp-1',
  kind: 'direct',
  unread: 0,
  lastMessageAt: null,
  target: null,
  emailChat: false,
  room: null,
  members: [],
  personIds: [],
  manual: false,
  pin: null,
  ...over,
});

const contact = (over: Partial<ContactDTO> = {}): ContactDTO => ({
  uid: 'u1',
  name: 'Alex Weber',
  org: null,
  emails: [],
  phones: [],
  ...over,
});

const accounts = [
  { backend: 'mail', accountId: 'mail-1' },
  { backend: 'xmpp', accountId: 'xmpp-1' },
];

export default async () => {
  describe('new conversation model', () => {
    describe('accounts', () => {
      it('collects the xmpp and mail accounts of rows and their members, once each', () => {
        const rows = [
          row({ id: 'a', backend: 'xmpp', accountId: 'xmpp-1' }),
          row({ id: 'b', backend: 'xmpp', accountId: 'xmpp-1' }),
          row({ id: 'c', backend: 'signal', accountId: 'signal-1' }),
          row({
            id: 'p',
            backend: 'signal',
            accountId: 'signal-1',
            members: [row({ id: 'm', backend: 'mail', accountId: 'mail-1' })],
          }),
        ];
        expect(routeAccounts(rows)).toStrictEqual([
          { backend: 'xmpp', accountId: 'xmpp-1' },
          { backend: 'mail', accountId: 'mail-1' },
        ]);
      });

      it('marks a mail route as email chat only for an opted-in account', () => {
        const rows = [
          row({ id: 'a', backend: 'mail', accountId: 'mail-1' }),
          row({ id: 'b', backend: 'mail', accountId: 'mail-2' }),
        ];
        const c = contact({ emails: ['alex@example.org'] });
        const routes = routeAccounts(rows, ['mail-2']);
        expect(
          draftEntry(
            c,
            routes.filter((r) => r.accountId === 'mail-1'),
          )?.members[0].emailChat,
        ).toBe(false);
        expect(
          draftEntry(
            c,
            routes.filter((r) => r.accountId === 'mail-2'),
          )?.members[0].emailChat,
        ).toBe(true);
      });
    });

    describe('carrier', () => {
      it('names Delta Chat for an opted-in mail account, Mail otherwise', () => {
        const c = contact({ emails: ['alex@example.org'], jids: ['alex@xmpp.example.org'] });
        const plain = [
          { backend: 'xmpp', accountId: 'xmpp-1' },
          { backend: 'mail', accountId: 'mail-1' },
        ];
        const chat = [
          { backend: 'xmpp', accountId: 'xmpp-1' },
          { backend: 'mail', accountId: 'mail-1', deltaChat: true },
        ];
        expect(contactSubtitle(c, plain)).toBe('XMPP · Mail');
        expect(contactSubtitle(c, chat)).toBe('XMPP · Delta Chat');
      });
    });

    describe('routes', () => {
      it('offers only protocols the contact has a bare address for, most trusted first', () => {
        const c = contact({
          emails: ['alex@example.org'],
          jids: ['alex@xmpp.example.org'],
          phones: ['+4912'],
        });
        expect(contactProtocols(c, accounts)).toStrictEqual(['xmpp', 'mail']);
        expect(contactSubtitle(c, accounts)).toBe('XMPP · Mail');
        expect(contactProtocols(contact({ phones: ['+4912'] }), accounts)).toStrictEqual([]);
        expect(contactProtocols(c, [{ backend: 'mail', accountId: 'mail-1' }])).toStrictEqual(['mail']);
      });

      it('builds a draft row whose composer can pick between the routes', () => {
        const c = contact({ emails: ['alex@example.org'], jids: ['alex@xmpp.example.org'] });
        const draft = draftEntry(c, accounts)!;
        expect(draft.id).toBe('new:u1');
        expect(draft.title).toBe('Alex Weber');
        expect(draft.conversationIds).toStrictEqual([]);
        expect(draft.members.map((m) => [m.backend, m.accountId, m.target])).toStrictEqual([
          ['xmpp', 'xmpp-1', 'alex@xmpp.example.org'],
          ['mail', 'mail-1', 'alex@example.org'],
        ]);
        expect(draftEntry(contact({ phones: ['+4912'] }), accounts)).toBeNull();
      });

      it('names a contact without a name by its address', () => {
        const draft = draftEntry(contact({ name: ' ', emails: ['x@example.org'] }), accounts)!;
        expect(draft.title).toBe('x@example.org');
      });
    });

    describe('existing conversations', () => {
      it('finds the row that already writes to one of the addresses, ignoring case', () => {
        const c = contact({ emails: ['Alex@Example.org'] });
        const mail = row({ id: 'mail-row', backend: 'mail', target: 'alex@example.org' });
        const merged = row({ id: 'person', backend: 'signal', members: [mail] });
        expect(existingEntry([row({ id: 'other', target: 'bo@example.org' }), mail], c)?.id).toBe('mail-row');
        expect(existingEntry([merged], c)?.id).toBe('person');
        expect(existingEntry([row({ id: 'g', kind: 'group', target: 'alex@example.org' })], c)).toBeNull();
        expect(existingEntry([], c)).toBeNull();
      });

      it('finds the SMS thread of a number written another way', async () => {
        const c = contact({ phones: ['0151 0000000'] });
        const sms = row({ id: 'sms-row', backend: 'sms', accountId: 'modem', target: '+491510000000' });
        expect(existingEntry([sms], c)?.id).toBe('sms-row');
        expect(existingEntry([sms], contact({ phones: ['0151 0000001'] }))).toBeNull();
        // A phone number is no address on Signal: its row is found only through the person.
        const signal = row({ id: 'sig', backend: 'signal', target: '+491510000000', personIds: ['p-1'] });
        expect(existingEntry([signal], c)).toBeNull();
        expect(existingEntry([signal], c, 'p-1')?.id).toBe('sig');
        expect(existingEntry([signal], c, 'p-2')).toBeNull();
      });
    });

    describe('SMS', () => {
      const withModem = [...accounts, { backend: 'sms', accountId: 'modem' }];

      it('uses the account id of the SMS backend', () => {
        expect(SMS_ACCOUNT).toBe(SMS_ACCOUNT_ID);
      });

      it('offers the modem once SMS is on and the account not paused', () => {
        expect(smsRouteAccounts({ backends: { sms: { enabled: true } } })).toStrictEqual([
          { backend: 'sms', accountId: 'modem' },
        ]);
        expect(smsRouteAccounts({ backends: { sms: { enabled: false } } })).toStrictEqual([]);
        expect(smsRouteAccounts({ backends: {} })).toStrictEqual([]);
        expect(
          smsRouteAccounts({ backends: { sms: { enabled: true } }, disabledAccounts: ['modem'] }),
        ).toStrictEqual([]);
        // The modem joins the accounts the list knows, once.
        const known = routeAccounts(
          [row({ id: 's', backend: 'sms', accountId: 'modem' })],
          [],
          withModem.slice(2),
        );
        expect(known).toStrictEqual([{ backend: 'sms', accountId: 'modem' }]);
      });

      it('writes to a contact by phone number only through SMS', () => {
        const c = contact({ phones: ['+49 151 0000000'], emails: ['alex@example.org'] });
        // A chat protocol before mail, as everywhere (`trustRank`).
        expect(contactProtocols(c, withModem)).toStrictEqual(['sms', 'mail']);
        expect(contactSubtitle(contact({ phones: ['+4912345'] }), withModem)).toBe('SMS');
        expect(draftEntry(contact({ phones: ['+4912345'] }), withModem)?.members[0].target).toBe('+4912345');
        expect(emptyMessage(false, withModem)).toBe(
          'No contacts with an XMPP address, a mail address or a phone number',
        );
        expect(emptyMessage(false, accounts)).toBe('No contacts with an XMPP or mail address');
      });

      it('finds a contact by a number typed without its spacing', () => {
        const c = contact({ phones: ['+49 151 000-0000'] });
        expect(contactMatches(c, '1510000000')).toBe(true);
        expect(contactMatches(c, '+49151')).toBe(true);
        expect(contactMatches(c, '99')).toBe(false);
      });

      it('offers a typed number nobody in the address book has', () => {
        const anna = contact({ uid: 'a', name: 'Anna', phones: ['0151 0000000'] });
        expect(isNumberQuery('+49 151 0000000')).toBe(true);
        expect(isNumberQuery('Anna')).toBe(false);
        expect(isNumberQuery('12')).toBe(false);
        expect(withTypedNumber([anna], '+49 151 0000000', withModem).map((c) => c.uid)).toStrictEqual(['a']);
        expect(withTypedNumber([anna], '0152 1111111', withModem).map((c) => c.uid)).toStrictEqual([
          'sms:0152 1111111',
          'a',
        ]);
        expect(withTypedNumber([anna], '0152 1111111', accounts).map((c) => c.uid)).toStrictEqual(['a']);
        expect(numberContact('0152 1111111').name).toBe('0152 1111111');
        expect(contactOfNumber([anna], '+491510000000')?.uid).toBe('a');
        expect(contactOfNumber([anna], 'Anna')).toBeNull();
      });
    });

    describe('search', () => {
      it('matches name, organisation and addresses; a blank query matches all', () => {
        const c = contact({ org: 'Studio', emails: ['alex@example.org'], jids: ['alex@xmpp.example.org'] });
        expect(contactMatches(c, '')).toBe(true);
        expect(contactMatches(c, ' weber ')).toBe(true);
        expect(contactMatches(c, 'studio')).toBe(true);
        expect(contactMatches(c, 'XMPP.EXAMPLE')).toBe(true);
        expect(contactMatches(c, 'nobody')).toBe(false);
      });

      it('offers reachable contacts by name', () => {
        const list = [
          contact({ uid: 'b', name: 'Bo', emails: ['bo@example.org'] }),
          contact({ uid: 'n', name: 'No address', phones: ['+4912'] }),
          contact({ uid: 'a', name: 'Ana', jids: ['ana@xmpp.example.org'] }),
        ];
        expect(offeredContacts(list, accounts, '').map((c) => c.uid)).toStrictEqual(['a', 'b']);
        expect(offeredContacts(list, accounts, 'bo').map((c) => c.uid)).toStrictEqual(['b']);
        expect(offeredContacts(list, [], '')).toStrictEqual([]);
      });
    });
  });
};
