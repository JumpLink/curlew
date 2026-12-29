/**
 * Sending in the Fediverse: one direct status, behind a `fediverse.send` permit.
 *
 * **A mention is the only address** (ADR 0029 §3), which has two sides. A name the server cannot place is
 * no error: the status is saved and reaches nobody. And an `@name` in the middle of a sentence is an
 * address as well: that person gets the message. So every recipient is looked up before anything is
 * written, a text that names somebody outside the chat is refused, and the people of the answer are
 * compared with the chat afterwards.
 */

import {
  _,
  type ChatAttachment,
  fmt,
  isChatRateLimitedError,
  type MessageSender,
  normalizeAddress,
  type ReplyTarget,
  type SenderFeatures,
  type SendingDeletion,
  type SendingEdit,
  type SendingMessage,
  type SendingReaction,
  type SendingReadSync,
  type SendPermit,
  type SentMessage,
} from '@curlew/protocol';
import { inspectSendFiles, type SendFile } from '@curlew/store';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { type ApiStatus, type FediverseApi, FediverseHttpError, FediverseLoggedOutError } from './api.ts';
import { chatIdOf, handleOf } from './handle.ts';
import { chatOf, FAVOURITE, type Self, seqOf, toMessage } from './map.ts';
import { groupChats } from './threads.ts';
import type { FediverseWriteApi, ServerLimits } from './write-api.ts';

/** What every server takes: Mastodon's default. The account's own server usually takes more. */
export const FEDIVERSE_SAFE_MESSAGE_CHARS = 500;

/** Files of one message. A server takes fewer per status, so they may go out as several. */
export const FEDIVERSE_MAX_FILES = 10;

/** Per file, whatever the server says: the bytes are held in memory while they upload. */
export const FEDIVERSE_MAX_FILE_BYTES = 100_000_000;

/** How far back unread conversations of one chat are looked for, in pages. */
const READ_PAGES = 3;

const LINK = /https?:\/\/\S+/giu;
/** Everything a server could take for a mention: more than the servers do, never less. */
const MENTION = /(?<![\p{L}\p{N}])@([\p{L}\p{N}_][\p{L}\p{N}_.-]*)(?:@([\p{L}\p{N}][\p{L}\p{N}.:-]*))?/giu;

/** The people a text would address, as handles; `local` when it names no server. */
export function addressedIn(text: string, domain: string): Array<{ handle: string; local: boolean }> {
  return [...text.replace(LINK, ' ').matchAll(MENTION)].map(([, name, server]) => {
    const clean = (part: string): string => part.replace(/[.:-]+$/, '');
    return server === undefined
      ? { handle: handleOf(clean(name), domain), local: true }
      : { handle: handleOf(`${name}@${clean(server)}`, domain), local: false };
  });
}

/** The length as Mastodon counts it: a link at a fixed size, a mention without its server. */
export function countedLength(text: string, link: number): number {
  const counted = text.replace(LINK, 'x'.repeat(link)).replace(MENTION, '@$1');
  return [...counted].length;
}

/** The files, as many statuses as they need: pictures share one, anything else stands alone. */
export function splitFiles<T extends { contentType: string }>(files: readonly T[], perStatus: number): T[][] {
  const groups: T[][] = [];
  let pictures: T[] | null = null;
  for (const file of files) {
    if (!file.contentType.startsWith('image/')) {
      groups.push([file]);
      pictures = null;
    } else if (pictures !== null && pictures.length < perStatus) {
      pictures.push(file);
    } else {
      groups.push((pictures = [file]));
    }
  }
  return groups;
}

/** Whether the server may have done what it was asked although no answer came. */
function isUnclear(error: unknown): boolean {
  if (error instanceof FediverseHttpError) return error.status >= 500;
  return !(error instanceof FediverseLoggedOutError) && !isChatRateLimitedError(error);
}

const squeezed = (text: string | null): string => (text ?? '').replace(/\s+/gu, ' ').trim();

interface Address {
  chatId: string;
  people: string[];
}

export class FediverseSender implements MessageSender {
  readonly features: SenderFeatures = {
    markdown: false,
    attachments: true,
    descriptions: true,
    replies: true,
    reactions: true,
    edits: true,
    deletes: true,
    readSync: true,
  };
  private readonly api: FediverseApi;
  private readonly write: FediverseWriteApi;
  private readonly self: Self;
  private readonly permit: SendPermit;
  private readonly known = new Set<string>();
  private serverLimits: Promise<ServerLimits> | null = null;

  constructor(api: FediverseApi, write: FediverseWriteApi, self: Self, permit: SendPermit) {
    this.api = api;
    this.write = write;
    this.self = self;
    this.permit = permit;
  }

  /** The chat the permit names, or a refusal — the permit is the second check. */
  private address(to: string): Address {
    if (!this.permit.addresses.includes(to)) {
      throw new Error(
        fmt(_('sending to {address} is not granted for account {account}'), {
          address: to,
          account: this.permit.account,
        }),
      );
    }
    const people = to.split(',').map((part) => normalizeAddress('fediverse', part));
    if (!people.every((handle) => handle !== null)) {
      throw new Error(fmt(_('{address} is not a Fediverse address like @name@example.org'), { address: to }));
    }
    const chatId = chatIdOf(this.self.handle, people);
    if (chatId === this.self.handle) {
      // GoToSocial lists no conversation for it, so curlew could never show what was sent.
      throw new Error(_('a note to yourself is not possible in the Fediverse: the server does not list it as a chat'));
    }
    return { chatId, people: chatId.split(',') };
  }

  private limits(): Promise<ServerLimits> {
    this.serverLimits ??= this.write.limits();
    // A failed read is tried again by the next message.
    this.serverLimits.catch(() => (this.serverLimits = null));
    return this.serverLimits;
  }

  async send(message: SendingMessage): Promise<SentMessage> {
    const { chatId, people } = this.address(message.to);
    const files = inspectSendFiles(message.attachments ?? [], {
      perFile: FEDIVERSE_MAX_FILE_BYTES,
      count: FEDIVERSE_MAX_FILES,
    });
    const limits = await this.limits();
    for (const file of files) checkFile(file, limits);
    // By path, not by position: a status takes a part of the files only.
    const descriptions = new Map<string, string>();
    for (const { path, description } of message.attachments ?? []) {
      const words = description?.trim() ?? '';
      if (words === '') continue;
      const length = [...words].length;
      if (length > limits.description) {
        throw new Error(
          fmt(_('the description of {file} has {length} characters, your server takes at most {max}'), {
            file: basename(path),
            length: String(length),
            max: String(limits.description),
          }),
        );
      }
      descriptions.set(path, words);
    }
    const text = message.text.trim();
    await this.checkText(text, people, limits);
    await this.checkPeople(people);

    let inReplyTo = message.replyTo?.remoteId ?? (await this.newest(chatId))?.id ?? null;
    const groups = files.length > 0 ? splitFiles(files, limits.files) : [[]];
    const sent: ApiStatus[] = [];
    let warning: string | undefined;
    for (const [index, group] of groups.entries()) {
      try {
        const mediaIds: string[] = [];
        for (const file of group) {
          const bytes = readFileSync(file.realPath);
          const { filename, contentType } = file;
          const description = descriptions.get(file.path);
          mediaIds.push(
            await this.write.upload({ bytes, filename, contentType, ...(description === undefined ? {} : { description }) }),
          );
        }
        const explicit = index === 0 && message.replyTo !== undefined;
        sent.push(await this.post({ chatId, people }, index === 0 ? text : '', mediaIds, inReplyTo, explicit));
        inReplyTo = sent[index].id;
      } catch (error) {
        if (sent.length === 0) throw error;
        // The first part is out: an error now would make the person send it a second time.
        const count = groups.slice(0, index).flat().length;
        warning = fmt(_('only {sent} of {all} files were sent: {reason}'), {
          sent: String(count),
          all: String(files.length),
          reason: error instanceof Error ? error.message : String(error),
        });
        break;
      }
    }
    const out = groups.slice(0, sent.length).flat();
    const echo: ChatAttachment[] = toMessage(sent[0], this.self).attachments ?? [];
    return {
      target: message.to,
      id: sent[0].id,
      sentAt: new Date(seqOf(sent[0])).toISOString(),
      chatRemoteId: chatId,
      encrypted: false,
      ...(warning === undefined ? {} : { warning }),
      ...(out.length === 0 ? {} : { attachments: out.map((f) => ({ filename: f.filename, size: f.size })) }),
      ...(echo.length === 0 ? {} : { echoAttachments: echo }),
    };
  }

  /** Too long, or addressed to somebody who is not in the chat: refused before anything is written. */
  private async checkText(text: string, people: readonly string[], limits: ServerLimits): Promise<void> {
    const length = countedLength(withPeople(people, text), limits.link);
    if (length > limits.characters) {
      throw new Error(
        fmt(_('your server takes at most {max} characters, this message has {length} — shorten it'), {
          max: String(limits.characters),
          length: String(length),
        }),
      );
    }
    for (const { handle, local } of addressedIn(text, this.self.domain)) {
      if (handle === this.self.handle || people.includes(handle)) continue;
      // A name without a server addresses somebody only when this server has such an account.
      if (local && (await this.api.account(handle)) === null) continue;
      throw new Error(
        fmt(_('{person} is not in this chat but would get the message, because an @ is an address here — remove the @'), {
          person: handle,
        }),
      );
    }
  }

  private async checkPeople(people: readonly string[]): Promise<void> {
    for (const handle of people) {
      if (this.known.has(handle)) continue;
      const known =
        (await this.api.account(handle)) !== null ||
        (await this.write.search(handle)).some((account) => handleOf(account.acct, this.self.domain) === handle);
      if (!known) {
        throw new Error(fmt(_('your server does not find {person} — nothing was sent'), { person: handle }));
      }
      this.known.add(handle);
    }
  }

  /** The newest message of a chat, so a new one continues its thread in other apps. */
  private async newest(chatId: string): Promise<ApiStatus | null> {
    const chats = groupChats(await this.api.conversations(1), this.self, await this.api.held());
    return chats.find((chat) => chat.chatId === chatId)?.chains[0].last ?? null;
  }

  private async post(
    { chatId, people }: Address,
    text: string,
    mediaIds: readonly string[],
    inReplyTo: string | null,
    explicit: boolean,
  ): Promise<ApiStatus> {
    const key = randomUUID();
    const status = { text: withPeople(people, text), mediaIds, key };
    let posted: ApiStatus;
    try {
      posted = await this.write.post({ ...status, inReplyTo });
    } catch (error) {
      if (error instanceof FediverseHttpError && error.status === 404 && inReplyTo !== null) {
        if (explicit) throw new Error(_('the message you answer no longer exists — nothing was sent'));
        // Only the thread was gone, which curlew had picked itself.
        posted = await this.write.post({ ...status, inReplyTo: null });
      } else {
        if (!isUnclear(error)) throw error;
        posted = await this.landed(chatId, text, mediaIds.length, inReplyTo);
      }
    }
    if (chatOf(posted, this.self) === chatId) return posted;
    // It names other people than the chat, or is not direct: take it back, whoever it reached.
    await this.write.remove(posted.id).catch(() => {});
    throw new Error(_('the server did not address the message to the people of this chat, so Curlew deleted it'));
  }

  /**
   * No answer came. GoToSocial ignores the idempotency key, so asking again could send twice:
   * the chat's newest message tells whether this one arrived.
   */
  private async landed(chatId: string, text: string, files: number, before: string | null): Promise<ApiStatus> {
    const last = await this.newest(chatId).catch(() => null);
    if (last !== null && last.id !== before) {
      const message = toMessage(last, this.self);
      const same = squeezed(message.text) === squeezed(text) && (last.media_attachments?.length ?? 0) === files;
      if (message.fromSelf && same) return last;
    }
    throw new Error(_('the server did not confirm the message — look at the chat before you send it again'));
  }

  /** One of the person's own messages of this chat, as the server has it now. */
  private async own(chatId: string, target: ReplyTarget): Promise<ApiStatus> {
    if (target.fromSelf !== true) throw new Error(_('only your own messages can be changed — nothing was sent'));
    const status = await this.api.status(target.remoteId);
    if (status === null) throw new Error(_('this message no longer exists on the server'));
    if (chatOf(status, this.self) !== chatId || !toMessage(status, this.self).fromSelf) {
      throw new Error(_('only your own messages can be changed — nothing was sent'));
    }
    return status;
  }

  /** The new text keeps the people, the files and the content warning: an edit replaces all of them. */
  async edit(edit: SendingEdit): Promise<void> {
    const { chatId, people } = this.address(edit.to);
    const status = await this.own(chatId, edit.target);
    if (status.poll) throw new Error(_('a message with a poll cannot be edited'));
    const shown = toMessage({ ...status, content: '', poll: null }, this.self).text ?? '';
    const typed = edit.text.trim();
    // curlew shows the warning as the first lines; it stays one only as long as it is still there.
    const kept = shown !== '' && typed.startsWith(shown);
    const text = kept ? typed.slice(shown.length).trim() : typed;
    await this.checkText(text, people, await this.limits());
    await this.checkPeople(people);
    const edited = await this.write.edit(status.id, {
      text: withPeople(people, text),
      mediaIds: (status.media_attachments ?? []).map((media) => media.id),
      ...(kept ? { warning: shown } : {}),
    });
    if (chatOf(edited, this.self) !== chatId) {
      throw new Error(_('the server changed who can read the edited message — look at it in another app'));
    }
  }

  async delete(deletion: SendingDeletion): Promise<void> {
    const { chatId } = this.address(deletion.to);
    await this.write.remove((await this.own(chatId, deletion.target)).id);
  }

  /** A favourite is the only reaction the API has (ADR 0029 §7). */
  async react(reaction: SendingReaction): Promise<void> {
    this.address(reaction.to);
    const plain = (emoji: string): string => emoji.replaceAll('\uFE0F', '');
    if (reaction.emoji !== null && plain(reaction.emoji) !== plain(FAVOURITE)) {
      throw new Error(fmt(_('the Fediverse has only one reaction, {emoji}'), { emoji: FAVOURITE }));
    }
    await this.write.favourite(reaction.target.remoteId, reaction.emoji !== null);
  }

  /** Only the person's own server learns it: the API has no read receipts. */
  async readSync(sync: SendingReadSync): Promise<void> {
    const { chatId } = this.address(sync.to);
    const upTo = Date.parse(sync.sentAt);
    const chat = groupChats(await this.api.conversations(READ_PAGES), this.self).find((c) => c.chatId === chatId);
    for (const chain of chat?.chains ?? []) {
      if (chain.unread && seqOf(chain.last) <= upTo) await this.write.markRead(chain.id);
    }
  }

  async close(): Promise<void> {}
}

const withPeople = (people: readonly string[], text: string): string => `${people.join(' ')} ${text}`.trimEnd();

function checkFile(file: SendFile, limits: ServerLimits): void {
  if (limits.types !== null && !limits.types.includes(file.contentType)) {
    throw new Error(
      fmt(_('your server does not take {name}: the Fediverse carries pictures, audio and video only'), {
        name: file.filename,
      }),
    );
  }
  const max = file.contentType.startsWith('image/') ? limits.imageBytes : limits.mediaBytes;
  if (max !== null && file.size > max) {
    throw new Error(
      fmt(_('{name} is larger than the {limit} MB your server takes'), {
        name: file.filename,
        limit: String(Math.floor(max / 1_000_000)),
      }),
    );
  }
}
