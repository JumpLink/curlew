/**
 * Whose conversation is a message? The contacts that ADR 0009 rules are written for.
 *
 * A mail message belongs to the person it came from. One the account sent itself belongs to the
 * people it went to — and to ALL of them, so a Cc cannot carry a body past a `deny`. Addresses are
 * compared exactly as the message spells them, like everywhere in the policy.
 */

import type { Conversation, MailAddress, MailMessageDTO } from '@curlew/protocol';
import { chatIdOfConversation, type IndexDatabase } from '@curlew/store';
import { contactReadMode, type Mode } from '../agent-access.ts';
import { type CurlewConfig, effectiveAgentAccess } from '../config.ts';
import { type ChatPerson, chatPeople } from '../lib/chat-target.ts';
import { type AgentAccess, requireAgentAccess } from './access.ts';
import { findAccountBackend, isSelf } from './send.ts';

export type SelfCheck = (account: string, address: string) => Promise<boolean>;

/** The addresses in a stored `Name <a@b>, c@d` list. */
export function emailsOf(list: string): string[] {
  const found: string[] = [];
  for (const match of list.matchAll(/<([^<>\s]+)>|([^\s,<>"]+@[^\s,<>"]+)/g)) {
    found.push(match[1] ?? match[2]);
  }
  return found;
}

export function emailsOfAddresses(list: readonly MailAddress[]): string[] {
  return list.map((a) => a.email);
}

/** Memoised: a search asks about the same address for every hit. */
export function selfChecker(config: CurlewConfig, agent: Pick<AgentAccess, 'isSelf'>): SelfCheck {
  if (agent.isSelf) return agent.isSelf;
  const memo = new Map<string, Promise<boolean>>();
  return (account, address) => {
    const key = JSON.stringify([account, address]);
    let known = memo.get(key);
    if (known === undefined) {
      known = findAccountBackend(config, account).then(
        (found) => (found === null ? false : isSelf(found.backend, found.account.id, address)),
        () => false,
      );
      memo.set(key, known);
    }
    return known;
  };
}

/** The contacts a mail message is with: the sender, or everyone it went to when the account sent it. */
export async function mailContacts(
  isSelfAddress: SelfCheck,
  account: string,
  from: readonly string[],
  others: readonly string[],
): Promise<string[]> {
  if (from.length > 0) {
    const own = await Promise.all(from.map((address) => isSelfAddress(account, address)));
    if (!own.every(Boolean)) return [...from];
  }
  return [...others];
}

/**
 * Require read access to the bodies of a chat or room, for every participant but the account
 * itself, asking ONCE for the whole set (`title` names the conversation in the prompt).
 *
 * A participant is one person with several addresses (the same human on Telegram and Signal). The
 * person is the account itself when ANY of the addresses is, because a backend only recognises its
 * own network's address; what has to be allowed is the chat's own address (`ChatPerson.names`).
 */
export async function requireParticipantsRead(
  config: CurlewConfig,
  agent: AgentAccess,
  account: string,
  people: readonly ChatPerson[],
  options: { title?: string | null; conversation?: string; askAboutGroup?: boolean } = {},
): Promise<void> {
  const isSelfAddress = selfChecker(config, agent);
  const others: ChatPerson[] = [];
  for (const person of people) {
    const known = [...new Set([...person.names, ...person.addresses])];
    const own = await Promise.all(known.map((address) => isSelfAddress(account, address)));
    if (!own.some(Boolean)) others.push(person);
  }
  // Only the account owner is in it (Saved Messages, a room of one): nobody else's words to guard.
  if (people.length > 0 && others.length === 0) return;
  const policy = effectiveAgentAccess(config);
  // One address stands for each person: the one whose rule decides, or the first to ask about.
  const contacts = others.flatMap(({ names, needs }) => {
    const withMode = (test: (mode: Mode | undefined) => boolean) =>
      names.find((name) => test(contactReadMode(policy, account, name)));
    const deciding =
      needs === 'one'
        ? withMode((mode) => mode !== undefined)
        : (withMode((mode) => mode === 'ask') ?? withMode((mode) => mode === undefined));
    return deciding ?? names[0] ?? [];
  });
  await requireAgentAccess(config, agent, account, contacts, 'read', {
    title: options.title || undefined,
    conversation: options.conversation,
    askAboutGroup: options.askAboutGroup,
    someUnnamed: others.some(({ names }) => names.length === 0),
    otherAddresses: others.flatMap(({ names, addresses }) => [...names, ...addresses]),
  });
}

/**
 * Require read access to one conversation of the index, whatever is read from it: message texts
 * and attachments go through here, so a rule for a group or a chat covers both.
 */
export async function requireConversationRead(
  db: IndexDatabase,
  config: CurlewConfig,
  agent: AgentAccess,
  conversation: Conversation,
): Promise<void> {
  const chatId = chatIdOfConversation(db, conversation.id);
  await requireParticipantsRead(
    config,
    agent,
    conversation.accountId,
    chatPeople(conversation, chatId === null ? null : { chatId }),
    {
      title: conversation.title,
      ...(conversation.kind === 'group'
        ? { conversation: conversation.id, askAboutGroup: conversation.backend !== 'mail' }
        : {}),
    },
  );
}

/** Require read access to a fetched mail message: to its sender, or to all its recipients when the account sent it. */
export async function requireMessageRead(
  config: CurlewConfig,
  agent: AgentAccess,
  message: Pick<MailMessageDTO, 'accountId' | 'from' | 'to' | 'cc'>,
): Promise<void> {
  const contacts = await mailContacts(
    selfChecker(config, agent),
    message.accountId,
    emailsOfAddresses(message.from),
    [...emailsOfAddresses(message.to), ...emailsOfAddresses(message.cc)],
  );
  await requireAgentAccess(config, agent, message.accountId, contacts, 'read');
}
