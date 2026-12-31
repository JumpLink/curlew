/**
 * Where a chat is written to: the one place the window's composer and an agent's reaction agree on.
 */

import type { AddressKind, Conversation } from '@curlew/protocol';
import { chatConversationId } from '@curlew/store';

// The address kind each backend sends to. A participant often carries addresses of several
// networks (a phone number first), and only the backend's own kind names the chat it can send to.
const SEND_KIND: Readonly<Record<string, AddressKind>> = {
  mail: 'email',
  signal: 'signal',
  telegram: 'telegram',
  whatsapp: 'whatsapp',
  matrix: 'matrix',
  xmpp: 'jid',
  fediverse: 'fediverse',
  sms: 'phone',
};

/**
 * The address the composer sends to. A Matrix message goes to a ROOM, so its target is the room id
 * the index holds as the chat's remote id (the form the send path's permit names) — for a direct
 * chat and a group alike, and null while the index has no room row for it. Every other backend
 * answers only a direct chat, by the other person's address.
 */
export function targetOf(conversation: Conversation, room: { chatId: string } | null = null): string | null {
  if (conversation.backend === 'matrix') return room?.chatId ?? null;
  // A Telegram group or channel is sent to by its marked chat id (negative), as the index stores it.
  if (conversation.backend === 'telegram' && conversation.kind === 'group') return room?.chatId ?? null;
  // A WhatsApp group is sent to by its group JID (ADR 0023), which only the chat row holds.
  if (conversation.backend === 'whatsapp' && conversation.kind === 'group') {
    return room?.chatId.endsWith('@g.us') === true ? room.chatId : null;
  }
  // An XMPP group is a MUC: the target is the room's bare JID, which the index holds as the
  // chat id. The group's participants are occupants, not addresses a send could name.
  if (conversation.backend === 'xmpp' && conversation.kind === 'group') return room?.chatId ?? null;
  // A Signal group is addressed by `group:<id>`, the chat id the index holds — the same string a
  // grant names and the send path's permit checks (ADR 0024). Whether curlew can actually send
  // into it is the send path's answer, not the list's: it needs the group's master key.
  if (conversation.backend === 'signal' && conversation.kind === 'group') return room?.chatId ?? null;
  // A Fediverse chat is named after its people (ADR 0029 §3), one or several.
  if (conversation.backend === 'fediverse' && conversation.kind === 'group') return room?.chatId ?? null;
  // An SMS thread is one number, held as the chat id. The participant may be a contact with
  // several numbers, and the first of them is not necessarily the one this thread texts.
  if (conversation.backend === 'sms' && conversation.kind === 'direct' && room !== null) {
    return room.chatId.startsWith('name:') ? null : room.chatId;
  }
  if (conversation.kind !== 'direct' || conversation.participants.length !== 1) return null;
  const kind = SEND_KIND[conversation.backend];
  if (kind === undefined) return null;
  const own = conversation.participants[0].addresses.filter((a) => a.kind === kind).map((a) => a.value);
  // The person may have two accounts on this network, and only one of them is in this chat.
  const { backend, accountId, id } = conversation;
  return (
    own.find((address) => address === room?.chatId) ??
    own.find((address) => id === chatConversationId(backend, accountId, address)) ??
    own[0] ??
    null
  );
}

/** One person of a conversation as the read rules see them (ADR 0032). */
export interface ChatPerson {
  /** The addresses a rule can name this person's part of the chat by. The first is the one to ask about. */
  names: readonly string[];
  /**
   * `one`: the names mean the same chat, and the first that has a rule decides. `every`: they may be
   * different accounts of the person, so each has to be readable.
   */
  needs: 'one' | 'every';
  /** Every address the index holds for the person, on any network. */
  addresses: readonly string[];
}

/**
 * Who has to be readable for a conversation to be readable. The index knows a person by all their
 * addresses, but a chat is with ONE of them: asking about the others would turn a one-to-one chat
 * into a "group" and make one "Always" write a rule per network. A second account of the person on
 * the same network is another chat, so a rule for it does not open this one.
 *
 * Mail is the exception. Its thread can hold messages from every mail address of the person, so
 * each of those needs access. The same goes for somebody the index has no address of the chat's own
 * network for.
 */
export function chatPeople(
  conversation: Conversation,
  room: { chatId: string } | null = null,
): ChatPerson[] {
  const { backend, kind, participants } = conversation;
  const ownKind = SEND_KIND[backend];
  const all = (person: Conversation['participants'][number]) => person.addresses.map((a) => a.value);
  if (kind === 'direct' && backend !== 'mail') {
    const chat = room?.chatId ?? targetOf(conversation);
    if (chat !== null) {
      const addresses = participants.flatMap(all);
      // A Matrix chat is a room, which the person's own address names just as well while they have one.
      const matrix = backend === 'matrix' ? participants.flatMap((p) => p.addresses.filter((a) => a.kind === ownKind)) : [];
      return [{ names: [chat, ...(matrix.length === 1 ? [matrix[0].value] : [])], needs: 'one', addresses }];
    }
  }
  return participants.flatMap((person): ChatPerson[] => {
    const addresses = all(person);
    const own = person.addresses.filter((a) => a.kind === ownKind).map((a) => a.value);
    const names = own.length > 0 ? own : addresses;
    // Mail asks about addresses, not people: an agent is allowed the mail of one of them, not of all.
    if (backend === 'mail' && names.length > 0) return names.map((name) => ({ names: [name], needs: 'one', addresses }));
    return [{ names, needs: 'every', addresses }];
  });
}
