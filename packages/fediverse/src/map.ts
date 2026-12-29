/**
 * From the API's statuses to curlew's messages. Pure.
 */

import type { ChatAttachment, ChatMessage, ChatPeer, ChatReaction } from '@curlew/protocol';
import type { ApiAccount, ApiMedia, ApiStatus } from './api.ts';
import { chatIdOf, handleOf } from './handle.ts';
import { decodeEntities, htmlToText, stripAddressing } from './html.ts';

/** Whose account it is, and the server's own name in handles. */
export interface Self {
  handle: string;
  domain: string;
}

/** A favourite, shown as the reaction it is (ADR 0029 §7). */
export const FAVOURITE = '❤️';

/**
 * The sequence of a status: when it was written, in milliseconds. Status ids are opaque and differ
 * per server, and both known kinds sort by this time anyway. A status of another server can ARRIVE after
 * a newer one; `session.ts` finds those through the notifications.
 */
export function seqOf(status: Pick<ApiStatus, 'created_at'>): number {
  const at = Date.parse(status.created_at);
  return Number.isFinite(at) ? at : 0;
}

export function toPeer(account: ApiAccount, domain: string): ChatPeer {
  const handle = handleOf(account.acct, domain);
  return {
    remoteId: handle,
    displayName: account.display_name?.trim() || null,
    addresses: [{ kind: 'fediverse', value: handle }],
    bot: account.bot === true,
  };
}

/** The chat a status belongs to, or null when it is not a direct one. */
export function chatOf(status: ApiStatus, self: Self): string | null {
  if (status.visibility !== 'direct') return null;
  return chatIdOf(self.handle, [
    handleOf(status.account.acct, self.domain),
    ...status.mentions.map((mention) => handleOf(mention.acct, self.domain)),
  ]);
}

const positive = (value: number | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : null;

/** The last part of a media address, which is all of a name there is. */
function filenameOf(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '') || null;
  } catch {
    return null;
  }
}

function toAttachment(media: ApiMedia): ChatAttachment | null {
  // `url` is null while the server still fetches or converts the file; the origin has it already.
  const url = media.url ?? media.remote_url ?? null;
  if (url === null) return null;
  // `gifv` is a silent, looping video.
  const kind =
    media.type === 'image' || media.type === 'audio'
      ? media.type
      : media.type === 'video' || media.type === 'gifv'
        ? 'video'
        : 'file';
  const original = media.meta?.original;
  const seconds = original?.duration;
  return {
    filename: filenameOf(url),
    // The API names no type; the download does.
    mimeType: null,
    size: null,
    kind,
    width: positive(original?.width),
    height: positive(original?.height),
    durationMs: seconds === undefined ? null : positive(seconds * 1000),
    handle: JSON.stringify({ url }),
    ...(media.preview_url && media.preview_url !== url && kind !== 'audio'
      ? { thumbHandle: JSON.stringify({ url: media.preview_url }) }
      : {}),
    ...(media.blurhash ? { blurHash: media.blurhash } : {}),
    ...(media.description?.trim() ? { description: media.description.trim() } : {}),
  };
}

/** The text of a status: its content warning first, the poll's options last. */
function textOf(status: ApiStatus, self: Self): Pick<ChatMessage, 'text' | 'mentions'> {
  const byUrl = new Map(
    status.mentions.flatMap((m) => (m.url ? [[m.url, handleOf(m.acct, self.domain)] as const] : [])),
  );
  const plain = stripAddressing(
    htmlToText(status.content, (href) => byUrl.get(href) ?? null, self.handle),
    new Set([handleOf(status.account.acct, self.domain), ...byUrl.values()]),
  );
  const warning = decodeEntities(status.spoiler_text ?? '').trim();
  const before = warning ? `${warning}\n\n` : '';
  const options = (status.poll?.options ?? []).map((option) => `\n• ${option.title ?? ''}`).join('');
  return {
    text: `${before}${plain.text}${options}`.trimEnd(),
    mentions: plain.mentions?.map((m) => ({ ...m, start: m.start + before.length, end: m.end + before.length })),
  };
}

export function toMessage(status: ApiStatus, self: Self): ChatMessage {
  const sender = toPeer(status.account, self.domain);
  const fromSelf = sender.remoteId === self.handle;
  const attachments = (status.media_attachments ?? []).flatMap((media) => toAttachment(media) ?? []);
  return {
    remoteId: status.id,
    // What `send` returned, so the copy shown while sending is replaced by this one.
    clientId: fromSelf ? status.id : null,
    seq: seqOf(status),
    sentAt: new Date(seqOf(status)).toISOString(),
    editedAt: status.edited_at ?? null,
    sender: fromSelf ? null : sender,
    fromSelf,
    ...textOf(status, self),
    hasAttachments: (status.media_attachments?.length ?? 0) > 0,
    ...(attachments.length > 0 ? { attachments } : {}),
    replyToRemoteId: status.in_reply_to_id ?? null,
    threadRemoteId: null,
  };
}

/** The favourites of a status as the complete set of its reactions. `others` are the people but oneself. */
export function toReactions(status: ApiStatus, others: readonly string[]): ChatReaction[] {
  const reactors: Array<string | null> = [...(status.favourited ? [null] : []), ...others];
  if (reactors.length === 0) return [{ remoteId: status.id, reactor: null, emoji: null, replaceAll: true }];
  return reactors.map((reactor, index) => ({
    remoteId: status.id,
    reactor,
    emoji: FAVOURITE,
    ...(index === 0 ? { replaceAll: true } : {}),
  }));
}
