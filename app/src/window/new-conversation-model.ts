/**
 * Starting a conversation with a contact who has none yet: which of the contact's addresses can
 * carry a first message, and the draft row the window shows until the index has a conversation.
 *
 * Only addresses the app can send to without asking the network first count. An XMPP address (a
 * JID), a mail address, a Fediverse handle and, for SMS, a phone number are exactly that (the
 * Fediverse sender looks the handle up itself and refuses one the server does not find); for Signal, WhatsApp and
 * Telegram a phone number is not, because each has to resolve it to an account of their own before
 * anything can go out, and Matrix has no field for it in an address book. Those protocols join in
 * once that lookup exists.
 */

import type { ContactDTO } from '@curlew/protocol';
import { _, normalizeAddress, samePhone } from '@curlew/protocol';

import { carriersOf, protocolLabel, type ListEntry } from './conversation-list-model.ts';
import { trustRank } from './conversation-model.ts';

/** An account of a protocol that takes a bare address. */
export interface RouteAccount {
  backend: string;
  accountId: string;
  /** A mail account opted into Delta Chat: a first message from it is an email chat. */
  deltaChat?: boolean;
}

const ADDRESS_BACKENDS = ['xmpp', 'mail', 'sms', 'fediverse'] as const;

function addressesOf(contact: ContactDTO, backend: string): string[] {
  const found =
    backend === 'xmpp'
      ? (contact.jids ?? [])
      : backend === 'mail'
        ? contact.emails
        : backend === 'sms'
          ? contact.phones
          : backend === 'fediverse'
            ? (contact.handles ?? [])
            : [];
  return found.map((a) => a.trim()).filter((a) => a !== '');
}

/** Does a row's target name this address? Phone numbers compare as lines, the rest letter for letter. */
function sameAddress(backend: string, target: string, address: string): boolean {
  if (backend !== 'sms') return target.toLowerCase() === address.toLowerCase();
  const a = normalizeAddress('phone', target);
  const b = normalizeAddress('phone', address);
  return a !== null && b !== null && samePhone(a, b);
}

/**
 * The accounts that can send to a bare address: those the window already knows (rows and their
 * members), plus `known` ones that have no conversation yet (the SMS modem or a Fediverse account,
 * switched on but never written through).
 */
export function routeAccounts(
  entries: readonly ListEntry[],
  deltaChatAccounts: readonly string[] = [],
  known: readonly RouteAccount[] = [],
): RouteAccount[] {
  const seen = new Map<string, RouteAccount>();
  for (const account of known) seen.set(`${account.backend}\u0000${account.accountId}`, account);
  const visit = (e: ListEntry) => {
    if (!(ADDRESS_BACKENDS as readonly string[]).includes(e.backend)) return;
    seen.set(`${e.backend}\u0000${e.accountId}`, {
      backend: e.backend,
      accountId: e.accountId,
      ...(e.backend === 'mail' && deltaChatAccounts.includes(e.accountId) ? { deltaChat: true } : {}),
    });
  };
  for (const e of entries) {
    visit(e);
    e.members.forEach(visit);
  }
  return [...seen.values()];
}

/** One member row per account the contact can be written through; the first address per protocol. */
function routeMembers(contact: ContactDTO, accounts: readonly RouteAccount[]): ListEntry[] {
  const members: ListEntry[] = [];
  for (const account of accounts) {
    const target = addressesOf(contact, account.backend)[0];
    if (target === undefined) continue;
    members.push({
      id: `new:${contact.uid}:${account.accountId}`,
      conversationIds: [],
      title: contact.name.trim() || target,
      backend: account.backend,
      accountId: account.accountId,
      kind: 'direct',
      unread: 0,
      lastMessageAt: null,
      target,
      emailChat: account.backend === 'mail' && account.deltaChat === true,
      room: null,
      members: [],
      personIds: [],
      manual: false,
      pin: null,
    });
  }
  return members.sort((a, b) => trustRank(a.backend) - trustRank(b.backend));
}

/** Protocols the contact can be reached on, most trusted first; empty when none fits. */
export function contactProtocols(contact: ContactDTO, accounts: readonly RouteAccount[]): string[] {
  return [...new Set(routeMembers(contact, accounts).map((m) => m.backend))];
}

/** "XMPP · Mail": what a row in the picker says about the contact. */
export function contactSubtitle(contact: ContactDTO, accounts: readonly RouteAccount[]): string {
  return carriersOf(routeMembers(contact, accounts)).map(protocolLabel).join(' · ');
}

/** The row to open for a contact who has no conversation yet; null when no address fits. */
export function draftEntry(contact: ContactDTO, accounts: readonly RouteAccount[]): ListEntry | null {
  const members = routeMembers(contact, accounts);
  const first = members[0];
  if (first === undefined) return null;
  return {
    ...first,
    id: `new:${contact.uid}`,
    members,
    target: null,
    emailChat: false,
  };
}

/**
 * The existing direct row that already writes to one of the contact's addresses, if any. With the
 * contact's participant id (`personId`), also the row of a chat on any network the index already
 * linked to that contact: a Signal chat found by its phone number is the person a text goes to.
 */
export function existingEntry(
  entries: readonly ListEntry[],
  contact: ContactDTO,
  personId?: string,
): ListEntry | null {
  const writes = (e: ListEntry) =>
    e.kind === 'direct' &&
    e.target !== null &&
    (ADDRESS_BACKENDS as readonly string[]).includes(e.backend) &&
    addressesOf(contact, e.backend).some((a) => sameAddress(e.backend, e.target!, a));
  const byAddress = entries.find((e) => writes(e) || e.members.some(writes));
  if (byAddress !== undefined || personId === undefined) return byAddress ?? null;
  return entries.find((e) => e.kind === 'direct' && e.personIds.includes(personId)) ?? null;
}

/** The SMS account id (`SMS_ACCOUNT_ID` in `@curlew/sms`; a unit test pins them together). */
export const SMS_ACCOUNT = 'modem';

/**
 * The modem as an account to write through, once SMS is switched on and the account is not paused,
 * even before it carried a single text: the list knows accounts only from their conversations.
 */
export function smsRouteAccounts(config: {
  backends: Readonly<Record<string, { enabled?: boolean } | undefined>>;
  disabledAccounts?: readonly string[];
}): RouteAccount[] {
  const on = config.backends.sms?.enabled === true && !(config.disabledAccounts ?? []).includes(SMS_ACCOUNT);
  return on ? [{ backend: 'sms', accountId: SMS_ACCOUNT }] : [];
}

/** The Fediverse accounts to write through, also one no direct message ever reached. */
export function fediverseRouteAccounts(
  config: {
    backends: Readonly<Record<string, { enabled?: boolean } | undefined>>;
    disabledAccounts?: readonly string[];
  },
  accountIds: Iterable<string>,
): RouteAccount[] {
  if (config.backends.fediverse?.enabled !== true) return [];
  return [...accountIds]
    .filter((id) => id.startsWith('fediverse-') && !(config.disabledAccounts ?? []).includes(id))
    .map((accountId) => ({ backend: 'fediverse', accountId }));
}

/**
 * True when the query (blank matches all) is part of the name, the organisation or an address. A
 * query of digits also finds a number written with spaces or dashes.
 */
export function contactMatches(contact: ContactDTO, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  const digits = q.replace(/[\s\-./()]/g, '');
  const byNumber =
    /^\+?\d{3,}$/.test(digits) && contact.phones.some((p) => p.replace(/[\s\-./()]/g, '').includes(digits));
  return (
    byNumber ||
    [contact.name, contact.org ?? '', ...contact.emails, ...(contact.jids ?? [])].some((s) =>
      s.toLowerCase().includes(q),
    )
  );
}

/** The contacts to offer: those with a usable address, matching the query, by name. */
export function offeredContacts(
  contacts: readonly ContactDTO[],
  accounts: readonly RouteAccount[],
  query: string,
): ContactDTO[] {
  return contacts
    .filter((c) => contactMatches(c, query) && contactProtocols(c, accounts).length > 0)
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Why the picker is empty, so the person knows whether to type less or add an address. */
export function emptyMessage(query: string, accounts: readonly RouteAccount[] = []): string {
  const typed = query.trim();
  if (typed.startsWith('@') && accounts.some((a) => a.backend === 'fediverse'))
    return _('Type the whole address, like @name@example.org');
  if (typed !== '') return _('No contact fits the search');
  return accounts.some((a) => a.backend === 'sms')
    ? _('No contacts with an XMPP address, a mail address or a phone number')
    : _('No contacts with an XMPP or mail address');
}

/** A number typed or linked to (`sms:`), as the contact the draft row is made from. */
export function numberContact(number: string, name: string | null = null): ContactDTO {
  return { uid: `sms:${number}`, name: name ?? number, org: null, emails: [], phones: [number] };
}

/** Whether the contact was made here from what somebody typed, and is in no address book. */
export function isTypedContact(contact: ContactDTO): boolean {
  return /^(sms|fediverse):/.test(contact.uid);
}

/** What the search field asks for: every kind of address one can type instead of a contact's name. */
export function searchHint(accounts: readonly RouteAccount[]): string {
  const sms = accounts.some((a) => a.backend === 'sms');
  const fediverse = accounts.some((a) => a.backend === 'fediverse');
  if (sms && fediverse) return _('Search, or type a number or @name@server');
  if (fediverse) return _('Search contacts or type @name@server');
  return sms ? _('Search contacts or type a number') : _('Search contacts');
}

/** The address-book contact that keeps this number, if any. */
export function contactOfNumber(contacts: readonly ContactDTO[], number: string): ContactDTO | null {
  const wanted = normalizeAddress('phone', number);
  if (wanted === null) return null;
  return (
    contacts.find((c) =>
      c.phones.some((p) => {
        const have = normalizeAddress('phone', p);
        return have !== null && samePhone(have, wanted);
      }),
    ) ?? null
  );
}

/**
 * A query that is a phone number: the address book is then read whole and filtered here, because
 * it keeps numbers formatted (`0151 234 5678`) and its own search compares letter for letter.
 */
export function isNumberQuery(query: string): boolean {
  return /^\+?[\d\s\-./()]{3,}$/.test(query.trim()) && /\d{3}/.test(query.replace(/\D/g, ''));
}

/**
 * The contacts to offer, led by the typed number itself when SMS can send to it and no offered
 * contact keeps it already: a text to a number that is not in the address book.
 */
export function withTypedNumber(
  offered: readonly ContactDTO[],
  query: string,
  accounts: readonly RouteAccount[],
): ContactDTO[] {
  const number = query.trim();
  if (!accounts.some((a) => a.backend === 'sms') || !isNumberQuery(number)) return [...offered];
  if (normalizeAddress('phone', number) === null || contactOfNumber(offered, number) !== null)
    return [...offered];
  return [numberContact(number), ...offered];
}

/**
 * The contacts to offer, led by a typed Fediverse handle. Only one that names its server counts: a
 * mail address has no leading @, and `@name` alone is somebody else on every server.
 */
export function withTypedHandle(
  offered: readonly ContactDTO[],
  query: string,
  accounts: readonly RouteAccount[],
): ContactDTO[] {
  const typed = query.trim();
  const handle = typed.startsWith('@') ? normalizeAddress('fediverse', typed) : null;
  if (handle === null || !accounts.some((a) => a.backend === 'fediverse')) return [...offered];
  if (offered.some((c) => c.handles?.some((h) => normalizeAddress('fediverse', h) === handle)))
    return [...offered];
  const contact = {
    uid: `fediverse:${handle}`,
    name: handle,
    org: null,
    emails: [],
    phones: [],
    handles: [handle],
  };
  return [contact, ...offered];
}
