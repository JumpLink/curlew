/**
 * Fediverse handles, and the chat they make.
 *
 * A chat is a SET OF PEOPLE, not a chain of statuses (ADR 0029 §3), so its remote id is the sorted
 * handles of everybody but the account, joined by commas: `@ben@example.org`, or
 * `@ben@example.org,@cora@social.example`. It needs no table to resolve, survives a rebuilt index,
 * and is the target a grant can name.
 */

import { normalizeAddress } from '@curlew/protocol';

/** The API's `acct` as a full handle: a local account comes without its server. */
export function handleOf(acct: string, domain: string): string {
  const bare = acct.trim().replace(/^@/, '').toLowerCase();
  return `@${bare.includes('@') ? bare : `${bare}@${domain.toLowerCase()}`}`;
}

/**
 * The chat between the account and `handles`. The account itself is left out, so the order in which
 * a status names people and who wrote it do not matter; nobody else at all is the chat with oneself.
 */
export function chatIdOf(self: string, handles: Iterable<string>): string {
  const others = [...new Set(handles)].filter((handle) => handle !== self).sort();
  return others.length === 0 ? self : others.join(',');
}

/** The people a chat id names, or null when it is not one. */
export function handlesOf(chatId: string): string[] | null {
  const handles = chatId.split(',');
  return handles.every((handle) => normalizeAddress('fediverse', handle) === handle) ? handles : null;
}
