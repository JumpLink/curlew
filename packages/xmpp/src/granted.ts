/**
 * The XMPP handle that may write — opened only with a send permit (ADR 0004 §5).
 *
 * The sync path holds an `XmppApi` and has no method that sends. This is the other handle, in the
 * same pattern as Signal's `guardedFetch`: it exists only once the caller proved a grant, and it
 * re-checks the address on every send, so a bug in a frontend's gate still cannot make it write
 * to a JID the grant does not name. Presence and carbons (follow mode) need only the account's
 * permit, which is why the permit is per account with the addresses it may reach.
 */

import type { ChatSession, SendPermit } from '@curlew/protocol';
import { normalizeAddress } from '@curlew/protocol';
import { aesGcmEncrypt, toHex } from '@curlew/omemo';
import { randomUUID } from 'node:crypto';
import { type XmppApi, type XmppLink, XmppQueryError } from './api.ts';
import { readOnly } from './client.ts';
import { MESSAGES } from './messages.ts';
import type { EncryptedStanza } from './omemo-stanza.ts';
import { bareJid, defaultNick, mdsPublish } from './stanza.ts';
import { type DecryptEntries, XmppChatSession } from './session.ts';
import { checkedSlotUrl } from './upload.ts';

/** The longest text one send carries. A chat message, not a document. */
export const MAX_TEXT_CHARS = 8_000;

/** What the grants allow for ONE account: the exact addresses `xmpp.send` names for it. */
export type { SendPermit };

export interface SentChat {
  /** The bare JID the message went to. */
  chatJid: string;
  /** The id it carries as `id` and `origin-id` (XEP-0359). */
  originId: string;
  /** Local send time, ISO 8601. */
  sentAt: string;
  /** Whether it went out under OMEMO. False means the peer has none, never a fallback (§7). */
  encrypted: boolean;
  /** For a file: the link as the peer received it (with the `aesgcm://` key fragment under OMEMO). */
  link?: string;
}

/** A file for `sendFile`: the bytes are read already, the name is shown to the peer. */
export interface FileToSend {
  bytes: Uint8Array;
  filename: string;
  contentType: string;
}

/** The extension of a name when it is short and plain, else none — all an encrypted upload keeps of it. */
function plainExtension(filename: string): string {
  const match = /\.([A-Za-z0-9]{1,10})$/.exec(filename);
  return match === null ? '' : `.${match[1].toLowerCase()}`;
}

/** The longest image URL one send carries. */
export const MAX_IMAGE_URL_CHARS = 2_000;

/**
 * An image URL is sent as the message body and as an OOB reference, so a client fetches it:
 * https only, no embedded credentials, no whitespace or control characters.
 */
export function validateImageUrl(url: string): string {
  if (url.length > MAX_IMAGE_URL_CHARS) throw new Error(MESSAGES.imageTooLong(MAX_IMAGE_URL_CHARS));
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(MESSAGES.imageNotHttps);
  }
  const unsafe = [...url].some((ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return code <= 0x20 || code === 0x7f;
  });
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password || unsafe) {
    throw new Error(MESSAGES.imageNotHttps);
  }
  return parsed.href;
}

/**
 * The account's OMEMO, opened by the backend for a caller that decrypts.
 *
 * Separate from the send permit because the two grants are separate: following an account may
 * decrypt without being allowed to send, and sending does not imply decrypting.
 */
export interface GrantedOmemo {
  readonly decrypt: DecryptEntries;
  /**
   * Encrypt one outgoing message for a peer, or answer null when the peer has no OMEMO devices
   * and plaintext is what they can read.
   *
   * A throw is a refusal (`OmemoSendRefusedError`) and the message is NOT sent in the clear —
   * that is ADR 0006 §7 and the reason this returns a stanza rather than a boolean. The policy
   * itself lives in `omemo-send.ts`; what this interface does is keep it out of here.
   */
  encrypt(to: string, text: string | null): Promise<EncryptedStanza | null>;
  /**
   * Whether a message to this peer goes out encrypted — the same decision `encrypt` makes, asked
   * BEFORE a file is uploaded, because a file's route depends on it. Throws what `encrypt`
   * throws: a refusal is a refusal at either step.
   */
  encrypts(to: string): Promise<boolean>;
  /**
   * The same for a ROOM: one stanza encrypted to every device of every `member` (ADR 0022 §4), or
   * null when no member uses OMEMO and the room goes in the clear. The members are real bare
   * JIDs; finding them is the session's job, because only it knows which room was entered.
   */
  encryptGroup(members: readonly string[], text: string | null): Promise<EncryptedStanza | null>;
  /** Whether a message to these members goes out encrypted — asked before a file is uploaded. */
  encryptsGroup(members: readonly string[]): Promise<boolean>;
  /**
   * Whether `encryption: "required"` names this address. The send path asks because a room that
   * cannot be encrypted at all is an ordinary room for most people and a refusal for someone who
   * asked never to send in the clear.
   */
  requires(jid: string): boolean;
  /** Releases what opening it took — the account's secret file. */
  close(): void;
}

/**
 * A room this session may send into: what it answered, and who a message has to be encrypted for.
 *
 * Resolved once per room per connection, because all three facts are properties of the room and
 * of the session's place in it — asking disco#info and the affiliation lists again for every
 * message would be three round trips per line typed.
 */
interface RoomTarget {
  /** The room's bare JID. */
  readonly jid: string;
  /** The nick the room handed out, which its reflection of our own messages carries. */
  readonly nick: string;
  /**
   * The real bare JIDs to encrypt to, including this account's own, or null when the room cannot
   * be encrypted at all and its messages go in the clear (ADR 0022 §4).
   */
  readonly members: readonly string[] | null;
  /** With `members: null`: what to tell someone whose config says never to send in the clear. */
  readonly plainOnly: string | null;
}

export class GrantedXmppSession {
  private readonly link: XmppLink;
  private readonly permit: SendPermit;
  private readonly newId: () => string;
  private readonly omemo: GrantedOmemo | undefined;
  /**
   * What each address turned out to be, once per connection: a room (with the nick it gave us and
   * who to encrypt to) or null for a person. A failed lookup is not kept — see `target`.
   */
  private readonly rooms = new Map<string, Promise<RoomTarget | null>>();

  constructor(
    link: XmppLink,
    permit: SendPermit,
    newId: () => string = randomUUID,
    omemo?: GrantedOmemo,
  ) {
    this.link = link;
    this.permit = permit;
    this.newId = newId;
    this.omemo = omemo;
  }

  /**
   * Send one chat message — encrypted when the peer has OMEMO devices and this session was
   * opened with OMEMO, plain text otherwise. Throws, writing nothing, unless the permit names
   * `to`.
   *
   * There is no third outcome. Either the message goes out encrypted, or it goes out to a peer
   * who has no OMEMO at all, or nothing is sent and the caller hears why (§7).
   */
  async send(
    to: string,
    text: string,
    now: () => Date = () => new Date(),
    answers?: { id: string; fromSelf: boolean },
    /**
     * The `origin-id` to send under instead of a fresh one (ADR 0021 §2): the caller's own name for
     * the send, so the archive's copy matches the echo it is showing — and so a retry of a send
     * whose acknowledgement was lost is the same message to the archive, not a second one.
     */
    originIdGiven?: string,
  ): Promise<SentChat> {
    const { jid: chatJid, room } = await this.target(to);
    if (text.trim().length === 0) throw new Error(MESSAGES.emptyText);
    if (text.length > MAX_TEXT_CHARS) throw new Error(MESSAGES.tooLong(MAX_TEXT_CHARS));
    const originId = originIdGiven ?? this.newId();
    const reply = answers && { id: answers.id, author: this.replyAuthor(chatJid, room, answers.fromSelf) };
    const encrypted = await this.encryptFor(chatJid, room, text);
    const group = room !== null;
    if (encrypted) {
      await this.link.sendEncrypted(chatJid, originId, encrypted, MESSAGES.omemoFallback, reply, group);
    } else await this.link.sendChat(chatJid, originId, text, undefined, reply, group);
    return { chatJid, originId, sentAt: now().toISOString(), encrypted: Boolean(encrypted) };
  }

  /**
   * Who XEP-0461 names as the author of the answered message.
   *
   * In a 1:1 chat that is a bare JID: the person, or the one the chat is with. In a room the XEP
   * wants the OCCUPANT JID, which is known only for our own messages (the room told us our nick
   * on the way in) — for somebody else's message the index holds the id but not the nick, so the
   * attribute is left out rather than filled with the room's address, which would claim the room
   * said it. The `to` attribute is a SHOULD and every client resolves a reply by its id.
   */
  private replyAuthor(chatJid: string, room: RoomTarget | null, fromSelf: boolean): string | null {
    if (room === null) return fromSelf ? bareJid(this.link.jid) : chatJid;
    return fromSelf ? `${room.jid}/${room.nick}` : null;
  }

  /**
   * The person's emoji on a message, replacing their earlier set; `null` takes it back. A
   * reaction cannot be encrypted (XEP-0444 has no payload for it), so an encrypted chat — 1:1 or
   * a room — refuses it rather than put the emoji in the clear next to messages that are not.
   */
  async react(to: string, targetId: string, emoji: string | null): Promise<void> {
    const { jid: chatJid, room } = await this.target(to);
    if (await this.encrypts(chatJid, room)) throw new Error(MESSAGES.reactNotEncrypted);
    await this.link.sendReaction(chatJid, this.newId(), targetId, emoji === null ? [] : [emoji], room !== null);
  }

  /**
   * Replaces the text of one of the person's own messages (XEP-0308). An encrypted chat refuses:
   * the correction would carry the new text in the clear next to messages that are not.
   */
  async correct(to: string, targetId: string, text: string): Promise<void> {
    const { jid: chatJid, room } = await this.target(to);
    if (text.trim().length === 0) throw new Error(MESSAGES.emptyText);
    if (text.length > MAX_TEXT_CHARS) throw new Error(MESSAGES.tooLong(MAX_TEXT_CHARS));
    if (await this.encrypts(chatJid, room)) throw new Error(MESSAGES.changeNotEncrypted);
    await this.link.sendCorrection(chatJid, this.newId(), targetId, text, room !== null);
  }

  /**
   * Tell the person's own other clients how far they read this chat (XEP-0490, a PEP item only the
   * account itself can read). A server without PEP, or without the node, is not an error: the
   * read position simply stays on this device.
   */
  async markDisplayed(to: string, stanzaId: string): Promise<void> {
    const chat = this.recipient(to);
    const by = bareJid(this.link.jid);
    try {
      try {
        await this.link.pepSet(mdsPublish({ chat, stanzaId, by, options: true }));
      } catch (error) {
        if (!(error instanceof XmppQueryError) || !['conflict', 'precondition-not-met', 'bad-request'].includes(error.condition)) throw error;
        await this.link.pepSet(mdsPublish({ chat, stanzaId, by, options: false }));
      }
    } catch (error) {
      if (error instanceof XmppQueryError && ['service-unavailable', 'feature-not-implemented'].includes(error.condition)) return;
      throw error;
    }
  }

  /**
   * Takes one of the person's own messages back for everyone (XEP-0424); not in an encrypted chat.
   * A room names the message by the stanza-id IT gave it (`roomStanzaId`, the archive id): that is
   * the id the spec asks for in a groupchat, and the one other clients look a retraction up by.
   */
  async retract(to: string, targetId: string, roomStanzaId?: string): Promise<void> {
    const { jid: chatJid, room } = await this.target(to);
    if (await this.encrypts(chatJid, room)) throw new Error(MESSAGES.changeNotEncrypted);
    const id = room !== null && roomStanzaId ? roomStanzaId : targetId;
    await this.link.sendRetraction(chatJid, this.newId(), id, room !== null);
  }

  /**
   * Send one image as its own message: body = the URL, plus an XEP-0066 `<x xmlns='jabber:x:oob'>`
   * carrying the same URL. Same permit check and same encryption rule as `send`.
   *
   * Encrypted, the URL goes INSIDE the payload and there is no `<x>` element: an out-of-band
   * reference is plaintext, and a plaintext link to the picture is most of what the encryption
   * was for. The receiving client then shows it as a link rather than inline, which is what
   * Conversations does for an encrypted URL it was not given a key for.
   */
  async sendImage(to: string, url: string, now: () => Date = () => new Date()): Promise<SentChat> {
    const { jid: chatJid, room } = await this.target(to);
    const href = validateImageUrl(url);
    const originId = this.newId();
    const group = room !== null;
    const encrypted = await this.encryptFor(chatJid, room, href);
    if (encrypted) {
      await this.link.sendEncrypted(chatJid, originId, encrypted, MESSAGES.omemoFallback, undefined, group);
    } else await this.link.sendChat(chatJid, originId, href, href, undefined, group);
    return { chatJid, originId, sentAt: now().toISOString(), encrypted: Boolean(encrypted) };
  }

  /**
   * Send one file as its own message: upload it (XEP-0363), then send the link.
   *
   * A peer without OMEMO gets the link as the body plus an XEP-0066 reference, which is how
   * every client shows a picture inline. A peer WITH OMEMO never gets a plaintext link — and a
   * plaintext upload would be the same leak: the file is encrypted with a fresh key first, uploaded
   * as opaque bytes under a random name, and the `aesgcm://` link carrying the key goes INSIDE the
   * OMEMO payload (the format Conversations and Dino read). If the peer's encryption disappears
   * between the check and the send, the upload stays and nothing is sent.
   *
   * Same permit check as `send`, before anything leaves.
   */
  async sendFile(to: string, file: FileToSend, now: () => Date = () => new Date()): Promise<SentChat> {
    const { jid: chatJid, room } = await this.target(to);
    const originId = this.newId();
    const group = room !== null;
    if (!(await this.encrypts(chatJid, room))) {
      const slot = await this.link.uploadSlot({
        filename: file.filename,
        size: file.bytes.length,
        contentType: file.contentType,
      });
      await this.link.putFile(slot, file);
      await this.link.sendChat(chatJid, originId, slot.getUrl, slot.getUrl, undefined, group);
      return { chatJid, originId, sentAt: now().toISOString(), encrypted: false, link: slot.getUrl };
    }
    const key = crypto.getRandomValues(new Uint8Array(32));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const bytes = await aesGcmEncrypt(key, iv, file.bytes);
    const name = `${randomUUID()}${plainExtension(file.filename)}`;
    const contentType = 'application/octet-stream';
    const slot = await this.link.uploadSlot({ filename: name, size: bytes.length, contentType });
    await this.link.putFile(slot, { bytes, contentType, filename: file.filename });
    const link = checkedSlotUrl(slot.getUrl);
    if (link === null) throw new Error(MESSAGES.uploadBadSlot(file.filename));
    const aesgcmLink = `aesgcm:${link.slice('https:'.length)}#${toHex(iv)}${toHex(key)}`;
    const encrypted = await this.encryptFor(chatJid, room, aesgcmLink);
    if (!encrypted) throw new Error(MESSAGES.encryptionLost(chatJid));
    await this.link.sendEncrypted(chatJid, originId, encrypted, MESSAGES.omemoFallback, undefined, group);
    return { chatJid, originId, sentAt: now().toISOString(), encrypted: true, link: aesgcmLink };
  }

  /** The bare JID to send to, or a throw: the permit is re-checked on every send (ADR 0004 §5). */
  private recipient(to: string): string {
    if (!this.permit.addresses.includes(to)) throw new Error(MESSAGES.notPermitted(this.permit.account, to));
    const chatJid = to.includes('/') ? null : normalizeAddress('jid', to);
    if (!chatJid || !chatJid.includes('@')) throw new Error(MESSAGES.notBare(to));
    return chatJid;
  }

  /**
   * The checked address plus, when it is a room, everything a send into it needs — asked once per
   * room per connection and remembered (ADR 0022 §3).
   *
   * The permit is still re-checked for every send by `recipient`; what is cached is only what the
   * SERVER said about the address, which does not change between two messages typed into the same
   * room. A lookup that threw is dropped from the cache: a room that was unreachable once must be
   * asked again rather than refuse every later send with a stale error.
   */
  private async target(to: string): Promise<{ jid: string; room: RoomTarget | null }> {
    const jid = this.recipient(to);
    let pending = this.rooms.get(jid);
    if (pending === undefined) {
      pending = this.resolveRoom(jid);
      this.rooms.set(jid, pending);
      pending.catch(() => this.rooms.delete(jid));
    }
    return { jid, room: await pending };
  }

  /**
   * Ask what the address is, and for a room enter it and work out who to encrypt to.
   *
   * The join happens here rather than at connect: a room drops a `groupchat` from someone who is
   * not an occupant, so the first send has to be preceded by it — and joining is presence, which
   * the person's other clients see, so it is not done merely because a room is in a bookmark.
   */
  private async resolveRoom(jid: string): Promise<RoomTarget | null> {
    const info = await this.link.roomInfo(jid);
    if (info === null) return null;
    const joined = await this.link.joinRoom(jid, defaultNick(this.link.jid));
    // Only a room that names its occupants AND fixes who they can be has a member list to
    // encrypt to (ADR 0022 §4). Anything else is a room whose readership we cannot enumerate.
    if (!info.nonAnonymous || !info.membersOnly) {
      return {
        jid,
        nick: joined.nick,
        members: null,
        plainOnly: MESSAGES.groupNotEncryptable(jid),
      };
    }
    const members = await this.link.roomMembers(jid);
    if (members.length === 0) {
      return { jid, nick: joined.nick, members: null, plainOnly: MESSAGES.groupNoMembers(jid) };
    }
    return { jid, nick: joined.nick, members, plainOnly: null };
  }

  /**
   * The `<encrypted>` element for this message, or null when it goes out in the clear.
   *
   * One place for both chat shapes so that no send method has to decide what a room is: a room
   * encrypts to its members, a person to their own devices, and a room that cannot be encrypted
   * at all refuses for the one person whose config says never to send plain.
   */
  private async encryptFor(
    chatJid: string,
    room: RoomTarget | null,
    text: string,
  ): Promise<EncryptedStanza | null | undefined> {
    if (this.omemo === undefined) return undefined;
    if (room === null) return this.omemo.encrypt(chatJid, text);
    if (room.members === null) {
      if (this.omemo.requires(chatJid)) throw new Error(room.plainOnly ?? MESSAGES.groupNotEncryptable(chatJid));
      return null;
    }
    return this.omemo.encryptGroup(room.members, text);
  }

  /** Whether this message will be encrypted — the same decision, asked before a file is uploaded. */
  private async encrypts(chatJid: string, room: RoomTarget | null): Promise<boolean> {
    if (this.omemo === undefined) return false;
    if (room === null) return this.omemo.encrypts(chatJid);
    if (room.members === null) {
      if (this.omemo.requires(chatJid)) throw new Error(room.plainOnly ?? MESSAGES.groupNotEncryptable(chatJid));
      return false;
    }
    return this.omemo.encryptsGroup(room.members);
  }

  /** Follow mode: carbons on, then the presence (available, show=away, priority -1). */
  goAvailable(): Promise<void> {
    return this.link.goAvailable();
  }

  onArrival(listener: () => void): () => void {
    return this.link.onArrival(listener);
  }

  onClosed(listener: (reason: string) => void): void {
    this.link.onClosed(listener);
  }

  /**
   * A chat session over THIS connection, for an archive catch-up. Closing it keeps the link open.
   *
   * It decrypts whenever the session was opened with OMEMO, so follow mode writes the same rows
   * `curlew sync` would: the daemon is the process that sees a message FIRST, and a message it
   * indexed textless would stay that way — the next sync finds nothing new to fetch for it.
   */
  chatSession(): ChatSession {
    const api: XmppApi = { ...readOnly(this.link), close: async () => {} };
    return new XmppChatSession(api, this.omemo?.decrypt);
  }

  async close(): Promise<void> {
    this.omemo?.close();
    await this.link.close();
  }
}
