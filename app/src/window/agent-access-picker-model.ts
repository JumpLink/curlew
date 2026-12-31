/**
 * What the picker of the "Agent access" page offers and which rules a choice becomes, as pure
 * functions — no GTK, no filesystem.
 *
 * The person picks chats, not addresses. A one-to-one chat becomes one contact rule for the
 * address it runs under. A group becomes a conversation rule, which covers everybody in it for
 * reading (ADR 0026); sending needs a contact rule for the group's own address, because a rule
 * that lets an agent read a group must never let it write there.
 */

import { _ } from '@curlew/protocol';

import { sanitizeName } from '../core/lib/contact-name.ts';
import type { Mode } from '../core/agent-access.ts';
import type { Choice, NewRule, RuleView, Scope } from './agent-access-model.ts';
import { type ListEntry, matches, NO_FILTER, protocolLabel } from './conversation-list-model.ts';

/** One chat to pick. A person on two networks has two, because a rule names one account. */
export interface PickRow {
  key: string;
  title: string;
  subtitle: string;
  /** What the rules say about it now; absent without a rule of its own. */
  modes?: { read: Choice; write: Choice };
  /** The row of the conversation list the chat belongs to: its title and picture are the person's choice. */
  person: ListEntry;
  /** The one chat behind this row. */
  chat: ListEntry;
}

/** Mail threads with several people have no address and no members to speak of; they keep contact rules. */
const isGroupChat = (chat: ListEntry): boolean => chat.kind === 'group' && chat.backend !== 'mail';

/**
 * The scopes a chat's rules have: where reading is decided and where sending is. Mail needs one per
 * address of the person, since reading the thread asks for each (ADR 0032).
 */
export function scopesOfChat(chat: ListEntry): { read: Scope[]; write: Scope | null } {
  const { accountId: account, target } = chat;
  const contact = target === null ? null : { account, contact: target };
  if (isGroupChat(chat)) {
    return { read: chat.conversationIds.map((conversation) => ({ account, conversation })), write: contact };
  }
  const more = (chat.mailAddresses ?? []).filter((address) => address !== target);
  return {
    read: contact === null ? [] : [contact, ...more.map((address) => ({ account, contact: address }))],
    write: contact,
  };
}

export function pickRows(
  entries: readonly ListEntry[],
  accountLabels: ReadonlyMap<string, string>,
  rules: readonly RuleView[] = [],
): PickRow[] {
  const byScope = new Map(rules.map((rule) => [scopeId(rule), rule]));
  const modesOf = (chat: ListEntry): PickRow['modes'] => {
    const { read, write } = scopesOfChat(chat);
    const reading = read.map((scope) => byScope.get(scopeId(scope))?.read ?? 'unset');
    const modes = {
      // Several scopes: only what holds for all of them holds for the chat.
      read: reading.every((mode) => mode === reading[0]) ? reading[0] : 'unset',
      write: (write === null ? undefined : byScope.get(scopeId(write))?.write) ?? 'unset',
    };
    return modes.read === 'unset' && modes.write === 'unset' ? undefined : modes;
  };
  return entries
    .filter((entry) => entry.self !== true)
    .flatMap((person) =>
      (person.members.length > 0 ? person.members : [person])
        .filter((chat) => scopesOfChat(chat).read.length > 0)
        .map((chat) => ({
          key: chat.id,
          title: sanitizeName(person.title) ?? person.title,
          subtitle: [
            isGroupChat(chat) ? _('Group') : undefined,
            protocolLabel(chat.backend),
            accountLabels.get(chat.accountId),
          ]
            .filter((part) => part !== undefined)
            .join(' · '),
          modes: modesOf(chat),
          person,
          chat,
        })),
    );
}

/** The rows whose name or address contains the query. Message texts are not searched. */
export function filterRows(rows: readonly PickRow[], query: string): PickRow[] {
  if (query.trim() === '') return [...rows];
  const filter = { ...NO_FILTER, query, scope: 'names' as const };
  return rows.filter((row) => matches(row.person, filter));
}

const modeOf = (choice: Choice): Mode | undefined => (choice === 'unset' ? undefined : choice);

/** The rules for one chat. A choice left at "not set" writes nothing for its kind. */
export function rulesForChat(chat: ListEntry, read: Choice, write: Choice): NewRule[] {
  const scopes = scopesOfChat(chat);
  const readMode = modeOf(read);
  const writeMode = modeOf(write);
  const modes = {
    ...(readMode === undefined ? {} : { read: readMode }),
    ...(writeMode === undefined ? {} : { write: writeMode }),
  };
  if (!isGroupChat(chat)) return scopes.read.map((scope) => ({ ...scope, ...modes }));
  return [
    ...(readMode === undefined ? [] : scopes.read.map((scope) => ({ ...scope, read: readMode }))),
    // The read mode goes along: sending is refused where reading is, and with "ask when no rule
    // applies" switched off an address without a read mode counts as refused.
    ...(writeMode === undefined || scopes.write === null ? [] : [{ ...scopes.write, ...modes }]),
  ];
}

export const scopeId = (scope: Scope): string =>
  JSON.stringify([scope.account, scope.contact ?? null, scope.conversation ?? null]);

export interface ChatOfRule {
  person: ListEntry;
  chat: ListEntry;
}

/** Which chat a rule is about, for its name and picture; keyed by `scopeId`. */
export function chatsByScope(entries: readonly ListEntry[]): Map<string, ChatOfRule> {
  const found = new Map<string, ChatOfRule>();
  for (const person of entries) {
    for (const chat of person.members.length > 0 ? person.members : [person]) {
      const { read, write } = scopesOfChat(chat);
      for (const scope of write === null ? read : [...read, write]) {
        const id = scopeId(scope);
        if (!found.has(id)) found.set(id, { person, chat });
      }
    }
  }
  return found;
}
