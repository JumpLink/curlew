/**
 * Where a chat is written to: the one place the window's composer and an agent's reaction agree on.
 */

import type { AddressKind, Conversation } from '@curlew/protocol';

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
  return conversation.participants[0].addresses.find((address) => address.kind === kind)?.value ?? null;
}
