/**
 * The Signal backend's send path: one plain-text 1:1 message, behind a saved `signal.send` grant.
 *
 * The address is the recipient's ACI, exactly as the index and `conversations_list` hold a direct
 * chat's remote id (`peerOf` in `map.ts`), so a grant target `<account>/<address>` matches what a
 * caller reads there. A phone number is not an address here: Signal resolves one to an ACI through
 * a service curlew does not speak (CDSI), and a grant has to name what the caller can read back.
 *
 * A group is the same path with a different envelope: the address is `group:<base64 group id>` as
 * the index holds it, the member list and the authorisation come from the group service, and the
 * message goes out once on a sender key rather than once per recipient (`group-send.ts`, ADR 0024).
 * Everything above the envelope — the body, the attachments, the quote, the reaction, the edit, the
 * delete, the transcript — is shared, so a group has the same features a direct chat has.
 *
 * What this path does NOT do, and refuses rather than approximates:
 *
 * - **sealed sender in a direct chat.** A 1:1 message goes out identified: the socket is
 *   authenticated as this device anyway, so the certificate would hide nothing from the server.
 *   A group message is sealed by construction (a multi-recipient envelope cannot be anything else).
 * - **styles, reactions, edits.** The body is the message. Attachments are encrypted, uploaded to
 *   the CDN and sent as pointers (`upload.ts`). A reply is a `quote` of
 *   the message it answers: its sent timestamp and its author's ACI, which is what a Signal
 *   remote id is made of.
 * - **splitting.** Past `SIGNAL_MAX_MESSAGE_BYTES` Signal sends the text as a long-message
 *   attachment; curlew does not build that one, so a longer text is refused, never cut.
 *
 * The fan-out is the part that has to be right: one ciphertext per recipient DEVICE, plus a
 * `SyncMessage.Sent` transcript to the user's own other devices — without that the phone never
 * shows what curlew wrote. The server answers a wrong device list with 409 (a device was missed
 * or is gone) or 410 (a session the recipient replaced); both are corrected and the send retried.
 *
 * Every request leaves through the per-permit gate in `guard.ts`, which allows two paths for the
 * permitted service ids and nothing else. The permit is checked here again, before any of it.
 */

import {
  _,
  type ChatAttachment,
  errText,
  fmt,
  probeMediaFile,
  type MessageSender,
  type ReplyTarget,
  type SendingDeletion,
  type SendingEdit,
  type SendingMessage,
  type SendingReaction,
  type SendingReadSync,
  type SendPermit,
  type SenderFeatures,
  type SentMessage,
} from '@curlew/protocol';
import { inspectSendFiles } from '@curlew/store';
import type * as Core from '@signalapp/libsignal-client';
import { readFileSync } from 'node:fs';
import { GroupSendPath, type GroupSendState } from './group-send.ts';
import { type GroupMembershipSource, groupKeyOf } from './groups.ts';
import type { ChatFetch, ChatResponseLike, GroupMembers } from './guard.ts';
import type { SignalLib } from './lib.ts';
import {
  attachmentHandle,
  GROUP_PREFIX,
  kindOfContentType,
  messageRemoteId,
  parseMessageRemoteId,
  VOICE_MESSAGE,
} from './map.ts';
import { basicAuth, JSON_TYPE, jsonBody } from './net.ts';
import { type DeviceAccount, fromBase64, NS, type SignalProtocolStore, toBase64 } from './protocol-store.ts';
import { ProtoWriter } from './proto.ts';
import { EnvelopeType, isAci, normalizeServiceId, padPlaintext, uuidToBytes } from './schema.ts';
import { type AttachmentUploader, httpsUploader, uploadAttachment } from './upload.ts';

/** Per file; the whole file is held in memory while it is encrypted. */
export const SIGNAL_MAX_FILE_BYTES = 64_000_000;
/** How many files one message carries. */
export const SIGNAL_MAX_FILES = 10;

/**
 * The longest text one message may carry. curlew refuses more rather than splitting it.
 *
 * Signal's own limit, from Signal-Desktop `ts/util/longAttachment.ts`
 * (`MAX_MESSAGE_BODY_BYTE_LENGTH = 2 * KIBIBYTE`): past it a client moves the whole text into a
 * `text/x-signal-plain` attachment and sends a truncated body. That needs an attachment upload,
 * which this path does not do, so the honest answer past the limit is no.
 */
export const SIGNAL_MAX_MESSAGE_BYTES = 2048;

/**
 * Field numbers from Signal's `SignalService.proto` (Signal-Desktop, Copyright Signal Messenger,
 * LLC, AGPL-3.0-only) — the few an outgoing text needs.
 *
 * A minimal `DataMessage` is a body and a timestamp. Fields 5 and 23 are left out on purpose:
 * `decodeDataMessage` reads their mere presence as a disappearing-messages timer, so writing a
 * zero there would make every message curlew sends look like a timer change on the next sync.
 */
const F = {
  content: { dataMessage: 1, syncMessage: 2, senderKeyDistribution: 7, editMessage: 11 },
  data: { body: 1, attachments: 2, quote: 8, timestamp: 7, groupV2: 15, reaction: 16, delete: 17 },
  /**
   * `GroupContextV2`: the group's master key and the revision the sender saw. It is what makes a
   * message a GROUP message — the receive path reads the chat id back out of it (`map.ts`), so
   * every copy of an outgoing group message carries it, the transcript included.
   */
  groupV2: { masterKey: 1, revision: 2 },
  /** `AttachmentPointer`; the CDN key and number are the current form, `cdnId` the legacy one. */
  attachment: {
    contentType: 2,
    key: 3,
    size: 4,
    digest: 6,
    fileName: 7,
    flags: 8,
    width: 9,
    height: 10,
    cdnNumber: 14,
    cdnKey: 15,
  },
  /** `EditMessage`: the sent timestamp of the message being replaced, and its new `DataMessage`. */
  edit: { targetSentTimestamp: 1, dataMessage: 2 },
  /** `DataMessage.Delete`: the sent timestamp of the message being deleted for everyone. */
  delete: { targetSentTimestamp: 1 },
  /** `DataMessage.Quote`; the author goes out in both forms, like the destination of a transcript. */
  quote: { id: 1, authorAci: 5, authorAciBinary: 8 },
  /** `DataMessage.Reaction`; the target author goes out in both forms, like a quote's. */
  reaction: { emoji: 1, remove: 2, targetAuthorAci: 4, targetSentTimestamp: 5, targetAuthorAciBinary: 6 },
  sync: { sent: 1, request: 4, read: 5 },
  /** `SyncMessage.Read`: which message was read, by author and sent timestamp; the author in both forms. */
  read: { timestamp: 2, senderAci: 3, senderAciBinary: 4 },
  /** `SyncMessage.Request`; the only type asked for is `CONTACTS`. */
  request: { type: 1 },
  sent: {
    timestamp: 2,
    message: 3,
    editMessage: 10,
    /** Deprecated string form. Written next to field 12: an older phone reads only this one. */
    destinationServiceId: 7,
    destinationServiceIdBinary: 12,
  },
} as const;

/** `SyncMessage.Request.Type.CONTACTS`. */
const REQUEST_CONTACTS = 1;

/**
 * `Content { syncMessage { request { type = CONTACTS } } }`: asks the primary device to upload the
 * contact list, which it does only when asked. Signal Desktop and signal-cli send it after linking.
 */
export function encodeContactsRequest(): Uint8Array {
  return new ProtoWriter()
    .message(
      F.content.syncMessage,
      new ProtoWriter().message(F.sync.request, new ProtoWriter().uint(F.request.type, REQUEST_CONTACTS)),
    )
    .finish();
}

/** `Content { syncMessage { read { senderAci, timestamp } } }`: this account read that message. */
export function encodeReadSync(senderAci: string, timestamp: number): Uint8Array {
  return new ProtoWriter()
    .message(
      F.content.syncMessage,
      new ProtoWriter().message(
        F.sync.read,
        new ProtoWriter()
          .uint(F.read.timestamp, timestamp)
          .string(F.read.senderAci, senderAci)
          .bytes(F.read.senderAciBinary, uuidToBytes(senderAci)),
      ),
    )
    .finish();
}

/** How often a 409/410 may send the request again before the mismatch counts as unresolvable. */
const MAX_CORRECTIONS = 3;

const UTF8 = new TextEncoder();

/** One bundle as `GET /v2/keys/{serviceId}/*` returns it; every key base64. */
interface DeviceBundleJson {
  deviceId: number;
  registrationId: number;
  preKey?: { keyId: number; publicKey: string } | null;
  signedPreKey?: { keyId: number; publicKey: string; signature: string } | null;
  pqPreKey?: { keyId: number; publicKey: string; signature: string } | null;
}

interface PreKeyResponseJson {
  identityKey: string;
  devices?: DeviceBundleJson[];
}

/** What the server names when it disagrees about a recipient's devices. */
interface MismatchJson {
  missingDevices?: number[];
  extraDevices?: number[];
  staleDevices?: number[];
}

/** One encrypted copy for one device, as `PUT /v1/messages/{serviceId}` takes it. */
interface OutgoingMessageJson {
  type: number;
  destinationDeviceId: number;
  destinationRegistrationId: number;
  content: string;
}

/**
 * What a GROUP send needs on top of a 1:1 one (ADR 0024). Absent: a group is refused by address,
 * which is what a connection built without it can do and nothing more.
 */
export interface SignalGroupSendSession {
  /** Who is in the group and the proof this account may write to them, from its master key. */
  membership: GroupMembershipSource;
  /**
   * The half of the gate that only the group service can fill in: a group grant names the group,
   * the message goes to its members' devices, and `admit` widens the gate to exactly the list
   * that came back for that group (`guard.ts`).
   */
  members: GroupMembers;
  /** The unauthenticated connection the one multi-recipient PUT leaves on (`net.ts`). */
  openMultiRecipient: () => Promise<{ fetch: ChatFetch; close(): Promise<void> }>;
  /** Signal's production parameters by default; a test that plays the group service passes its own. */
  serverPublicParams?: Uint8Array;
}

/** What one granted sender needs. `fetch` is already wrapped in `sendFetch` by `openSender`. */
export interface SignalSendSession {
  lib: SignalLib;
  store: SignalProtocolStore;
  account: DeviceAccount;
  fetch: ChatFetch;
  /** Puts an encrypted attachment on the CDN — a test plays the CDN. Real HTTPS by default. */
  upload?: AttachmentUploader;
  /** What a group send needs; without it `group:<id>` is refused as it was before ADR 0024. */
  groups?: SignalGroupSendSession;
  onClose: () => Promise<void>;
  /**
   * Run one whole send — encrypt, PUT, flush — with the protocol store to itself.
   *
   * The direct path opens the session file for the send alone and needs nothing here. A send on a
   * LIVE receive session (`backend.ts`, `DeliverySession.openSender`) shares the store with the
   * receiver, and passes its queue: the fence belongs around the send as a whole, so it sits here
   * rather than at one call site, where the next method added would walk straight past it.
   */
  exclusive?: <T>(send: () => Promise<T>) => Promise<T>;
}

/**
 * Where one message goes. A direct chat is an ACI; a group is its chat id plus everything the
 * group service said about it, read once per send (`destination`).
 */
type Destination = { kind: 'direct'; aci: string } | { kind: 'group'; chatId: string; state: GroupSendState };

/** Refuses text over Signal's limit before anything is uploaded or sent. */
function checkTextLength(text: string): void {
  const bytes = UTF8.encode(text).length;
  if (bytes > SIGNAL_MAX_MESSAGE_BYTES) {
    throw new Error(
      fmt(_('a Signal message holds at most {max} bytes of text, this one has {bytes} — shorten it'), {
        max: String(SIGNAL_MAX_MESSAGE_BYTES),
        bytes: String(bytes),
      }),
    );
  }
}

/** A status, never the response body: that can quote the message or name other people. */
function statusOf(response: ChatResponseLike): string {
  return `HTTP ${response.status}`;
}

function parseJson<T>(response: ChatResponseLike, what: string): T {
  try {
    return JSON.parse(new TextDecoder().decode(response.body ?? new Uint8Array())) as T;
  } catch {
    throw new Error(fmt(_('Signal answered {what} with something that is not JSON'), { what }));
  }
}

export class SignalSender implements MessageSender {
  /**
   * Signal's body is plain text. It does carry styling, as ranges in a second field
   * (`BodyRange`), which is not curlew's chat Markdown and not what this path sends.
   */
  readonly features: SenderFeatures = {
    markdown: false,
    attachments: true,
    replies: true,
    reactions: true,
    edits: true,
    deletes: true,
    readSync: true,
  };
  private readonly lib: SignalLib;
  private readonly store: SignalProtocolStore;
  private readonly account: DeviceAccount;
  private readonly fetch: ChatFetch;
  private readonly upload: AttachmentUploader;
  private readonly permit: SendPermit;
  private readonly onClose: () => Promise<void>;
  private readonly exclusive: <T>(send: () => Promise<T>) => Promise<T>;
  private readonly groups: SignalGroupSendSession | null;
  /** The group path, built on first use: it is only reachable for a permit that names a group. */
  private path: GroupSendPath | null = null;

  constructor(session: SignalSendSession, permit: SendPermit) {
    this.lib = session.lib;
    this.store = session.store;
    this.account = session.account;
    this.fetch = session.fetch;
    this.upload = session.upload ?? httpsUploader();
    this.permit = permit;
    this.onClose = session.onClose;
    this.exclusive = session.exclusive ?? ((send) => send());
    this.groups = session.groups ?? null;
  }

  send(message: SendingMessage): Promise<SentMessage> {
    return this.exclusive(() => this.sendNow(message));
  }

  react(reaction: SendingReaction): Promise<void> {
    return this.exclusive(() => this.reactNow(reaction));
  }

  edit(edit: SendingEdit): Promise<void> {
    return this.exclusive(() => this.editNow(edit));
  }

  delete(deletion: SendingDeletion): Promise<void> {
    return this.exclusive(() => this.deleteNow(deletion));
  }

  readSync(sync: SendingReadSync): Promise<void> {
    return this.exclusive(() => this.readSyncNow(sync));
  }

  /**
   * `Content { syncMessage { read { senderAci, timestamp } } }` to this account's OTHER devices
   * only. It is a transcript, not a receipt: nothing goes to the peer, who is never asked.
   */
  private async readSyncNow(sync: SendingReadSync): Promise<void> {
    this.permitted(sync.to);
    const { authorAci, sentTimestamp } = parseMessageRemoteId(sync.target.remoteId);
    const delivered = await this.deliver(
      this.account.aci,
      encodeReadSync(authorAci, sentTimestamp),
      Date.now(),
      [this.account.deviceId],
    );
    if (delivered === 0)
      throw new Error(_('this account has no other Signal device to tell — nothing was sent'));
  }

  /**
   * Ask this account's other devices (the phone) for the contact list. Goes only to the own ACI,
   * never to the one device it is sent from. Returns how many devices were asked.
   */
  requestContacts(): Promise<number> {
    return this.exclusive(() => this.requestContactsNow());
  }

  /** `requestContacts` for a caller that already holds the store fence. */
  requestContactsNow(): Promise<number> {
    return this.deliver(this.account.aci, encodeContactsRequest(), Date.now(), [this.account.deviceId]);
  }

  /** The sent timestamp of a message of the person's own, or a refusal before anything is sent. */
  private ownTimestamp(target: ReplyTarget): number {
    const { authorAci, sentTimestamp } = parseMessageRemoteId(target.remoteId);
    if (target.fromSelf !== true || authorAci !== this.account.aci) {
      throw new Error(_('only your own messages can be changed — nothing was sent'));
    }
    return sentTimestamp;
  }

  /** An `EditMessage`: the new text under a timestamp of its own, naming the message it replaces. */
  private async editNow(edit: SendingEdit): Promise<void> {
    const dest = await this.destination(edit.to);
    const target = this.ownTimestamp(edit.target);
    checkTextLength(edit.text);
    const timestamp = Date.now();
    const dataMessage = new ProtoWriter().string(F.data.body, edit.text).uint(F.data.timestamp, timestamp);
    await this.transmit(dest, dataMessage, timestamp, target);
  }

  /** A `DataMessage` whose `delete` names the message taken back for everyone. */
  private async deleteNow(deletion: SendingDeletion): Promise<void> {
    const dest = await this.destination(deletion.to);
    const target = this.ownTimestamp(deletion.target);
    const timestamp = Date.now();
    const dataMessage = new ProtoWriter()
      .uint(F.data.timestamp, timestamp)
      .message(F.data.delete, new ProtoWriter().uint(F.delete.targetSentTimestamp, target));
    await this.transmit(dest, dataMessage, timestamp);
  }

  private async reactNow(reaction: SendingReaction): Promise<void> {
    const dest = await this.destination(reaction.to);
    const emoji = reaction.emoji ?? reaction.previous;
    if (emoji === undefined) {
      throw new Error(_('Signal needs the emoji being taken back — nothing was sent'));
    }
    const target = parseMessageRemoteId(reaction.target.remoteId);
    const timestamp = Date.now();
    const dataMessage = new ProtoWriter().uint(F.data.timestamp, timestamp).message(
      F.data.reaction,
      new ProtoWriter()
        .string(F.reaction.emoji, emoji)
        .bool(F.reaction.remove, reaction.emoji === null ? true : null)
        .string(F.reaction.targetAuthorAci, target.authorAci)
        .uint(F.reaction.targetSentTimestamp, target.sentTimestamp)
        .bytes(F.reaction.targetAuthorAciBinary, uuidToBytes(target.authorAci)),
    );
    await this.transmit(dest, dataMessage, timestamp);
  }

  private async sendNow(message: SendingMessage): Promise<SentMessage> {
    const dest = await this.destination(message.to);
    const files = inspectSendFiles(message.attachments ?? [], {
      perFile: SIGNAL_MAX_FILE_BYTES,
      count: SIGNAL_MAX_FILES,
    });
    checkTextLength(message.text);
    // Every file is uploaded before anything is sent, so a failed upload means nothing went out.
    const pointers: ProtoWriter[] = [];
    const echoAttachments: ChatAttachment[] = [];
    for (const file of files) {
      const uploaded = await uploadAttachment(
        readFileSync(file.realPath),
        this.account,
        this.fetch,
        this.upload,
      );
      const probe = probeMediaFile(file.realPath, file.contentType);
      // The network does not give this device its own message back, so the index keeps the file
      // with the handle the receive path would have written.
      echoAttachments.push({
        filename: file.filename,
        mimeType: file.contentType,
        size: uploaded.size,
        kind: probe.voice ? 'voice' : kindOfContentType(file.contentType),
        width: probe.width,
        height: probe.height,
        durationMs: probe.durationMs,
        handle: attachmentHandle({
          cdnNumber: uploaded.cdnNumber,
          cdnKey: uploaded.cdnKey,
          cdnId: null,
          key: toBase64(uploaded.key),
          digest: toBase64(uploaded.digest),
          size: uploaded.size,
        }),
      });
      pointers.push(
        new ProtoWriter()
          .string(F.attachment.contentType, file.contentType)
          .bytes(F.attachment.key, uploaded.key)
          .uint(F.attachment.size, uploaded.size)
          .bytes(F.attachment.digest, uploaded.digest)
          .string(F.attachment.fileName, file.filename)
          .uint(F.attachment.cdnNumber, uploaded.cdnNumber)
          .string(F.attachment.cdnKey, uploaded.cdnKey)
          .uint(F.attachment.flags, probe.voice ? VOICE_MESSAGE : null)
          .uint(F.attachment.width, probe.width)
          .uint(F.attachment.height, probe.height),
      );
    }
    // The sent timestamp is the message's identity on this network, together with its author.
    const timestamp = Date.now();
    const dataMessage = new ProtoWriter().string(F.data.body, message.text).uint(F.data.timestamp, timestamp);
    for (const pointer of pointers) dataMessage.message(F.data.attachments, pointer);
    if (message.replyTo) {
      const quoted = parseMessageRemoteId(message.replyTo.remoteId);
      dataMessage.message(
        F.data.quote,
        new ProtoWriter()
          .uint(F.quote.id, quoted.sentTimestamp)
          .string(F.quote.authorAci, quoted.authorAci)
          .bytes(F.quote.authorAciBinary, uuidToBytes(quoted.authorAci)),
      );
    }

    const warning = await this.transmit(dest, dataMessage, timestamp);

    return {
      target: message.to,
      // What the receive path uses as the remote id of our own messages, so the transcript that
      // comes back replaces curlew's local echo instead of adding a second copy.
      id: messageRemoteId(this.account.aci, timestamp),
      sentAt: new Date(timestamp).toISOString(),
      chatRemoteId: dest.kind === 'group' ? dest.chatId : dest.aci,
      encrypted: true,
      ...(warning === undefined ? {} : { warning }),
      ...(echoAttachments.length === 0
        ? {}
        : {
            attachments: files.map((f) => ({ filename: f.filename, size: f.size })),
            echoAttachments,
          }),
    };
  }

  /**
   * Deliver one `DataMessage` to the recipient and, as a transcript, to this account's other
   * devices. Returns the gap in a sentence when the recipient has it but the transcript failed.
   *
   * With `editOf`, the message goes out as an `EditMessage` replacing the one sent at that
   * timestamp, in the copies (`Content`) and in the transcript (`Sent`) alike.
   */
  private async transmit(
    dest: Destination,
    dataMessage: ProtoWriter,
    timestamp: number,
    editOf?: number,
  ): Promise<string | undefined> {
    // Before anything is wrapped: `edit` and the transcript both serialise this writer, and a copy
    // of a group message without its group context would arrive as a message from nowhere.
    if (dest.kind === 'group') {
      dataMessage.message(
        F.data.groupV2,
        new ProtoWriter()
          .bytes(F.groupV2.masterKey, dest.state.masterKey)
          .uint(F.groupV2.revision, dest.state.revision ?? 1),
      );
    }
    const own = dest.kind === 'direct' && dest.aci === this.account.aci;
    const edit =
      editOf === undefined
        ? undefined
        : new ProtoWriter().uint(F.edit.targetSentTimestamp, editOf).message(F.edit.dataMessage, dataMessage);
    // The recipient first: a transcript on the phone for a message the recipient never got would
    // show the user something that does not exist.
    if (!own) {
      const content = new ProtoWriter()
        .message(edit ? F.content.editMessage : F.content.dataMessage, edit ?? dataMessage)
        .finish();
      if (dest.kind === 'group') {
        await this.groupPath(this.groupPermit(dest.chatId)).send(dest.chatId, dest.state, content, timestamp);
      } else {
        await this.deliver(dest.aci, content, timestamp);
      }
    }

    const sent = new ProtoWriter()
      .uint(F.sent.timestamp, timestamp)
      .message(edit ? F.sent.editMessage : F.sent.message, edit ?? dataMessage);
    // A group transcript names no destination: the group context inside the message is what says
    // where it went, and a destination next to it would read as a second, direct chat.
    if (dest.kind === 'direct') {
      sent
        .string(F.sent.destinationServiceId, dest.aci)
        .bytes(F.sent.destinationServiceIdBinary, uuidToBytes(dest.aci));
    }
    const transcript = new ProtoWriter()
      .message(F.content.syncMessage, new ProtoWriter().message(F.sync.sent, sent))
      .finish();

    let warning: string | undefined;
    let delivered = 0;
    try {
      delivered = await this.deliver(this.account.aci, transcript, timestamp, [this.account.deviceId]);
    } catch (error) {
      // For a note to self the transcript IS the delivery: its failure means nothing was sent.
      if (own) throw error;
      // Otherwise the recipient already has the message. Reporting the call as failed would get
      // it sent twice on a retry, so the delivery stands and the gap is named in the answer.
      warning = fmt(
        _(
          "the message was delivered, but this account's other devices were not told about it ({reason}) — it will not appear on the phone",
        ),
        { reason: errText(error) },
      );
    }
    if (own && delivered === 0) {
      throw new Error(
        _(
          "a note to self is stored on this account's other devices, and this account has none — nothing was sent",
        ),
      );
    }
    return warning;
  }

  async close(): Promise<void> {
    await this.onClose();
  }

  /**
   * Where `to` goes, with the permit checked first (ADR 0004) and, for a group, the group service
   * asked second (ADR 0024).
   *
   * The order is the point: nothing about a group leaves the process until a grant has named that
   * exact group, and the member list that comes back then widens the request gate to those
   * people and nobody else (`GroupMembers.admit`).
   */
  private async destination(to: string): Promise<Destination> {
    if (!to.startsWith(GROUP_PREFIX)) return { kind: 'direct', aci: this.recipient(to) };
    const groups = this.groupPermit(to);
    const masterKey = groupKeyOf(this.store, to);
    if (!masterKey) {
      throw new Error(
        _(
          'curlew has no key for this Signal group: it only learns one from a message received in the group — nothing was sent',
        ),
      );
    }
    const membership = await groups.membership(masterKey);
    if (membership.members.length === 0) {
      throw new Error(
        _(
          'Signal lists nobody in this group, which is what it answers for a group this account has left — nothing was sent',
        ),
      );
    }
    groups.members.admit(to, membership.members);
    return {
      kind: 'group',
      chatId: to,
      state: {
        groupId: fromBase64(to.slice(GROUP_PREFIX.length)),
        masterKey,
        revision: membership.revision,
        members: membership.members,
        endorsements: membership.endorsements,
      },
    };
  }

  /**
   * The group half of the permit check: a grant has to name this group EXACTLY, and the
   * connection has to be one that can send into groups at all.
   *
   * A group id is not normalized — it is the base64 the index holds, and the grant target is the
   * same string, so there is nothing to fold. Without `this.groups` the sender was built for 1:1
   * sending only, which is what every caller before ADR 0024 gets.
   */
  private groupPermit(to: string): SignalGroupSendSession {
    if (!this.permit.addresses.includes(to)) {
      throw new Error(
        fmt(_('sending to {address} is not granted for account {account}'), {
          address: to,
          account: this.permit.account,
        }),
      );
    }
    if (!this.groups) {
      throw new Error(_('this Signal connection cannot send into groups — nothing was sent'));
    }
    return this.groups;
  }

  /** The permit check alone, for the one thing that tells nobody but this account's own devices. */
  private permitted(to: string): void {
    if (to.startsWith(GROUP_PREFIX)) {
      this.groupPermit(to);
      return;
    }
    this.recipient(to);
  }

  /** The sender-key path, built on first use from this sender's own store, fetch and devices. */
  private groupPath(groups: SignalGroupSendSession): GroupSendPath {
    this.path ??= new GroupSendPath({
      lib: this.lib,
      store: this.store,
      account: this.account,
      fetch: this.fetch,
      openMultiRecipient: groups.openMultiRecipient,
      devicesOf: (aci, refresh) => this.devicesOf(aci, [], refresh),
      deliver: (aci, content, timestamp) => this.deliver(aci, content, timestamp),
      encodeDistribution: (message) =>
        new ProtoWriter().bytes(F.content.senderKeyDistribution, message).finish(),
      checkIdentities: () => this.refuseIdentityChange(),
      ...(groups.serverPublicParams ? { serverPublicParams: groups.serverPublicParams } : {}),
    });
    return this.path;
  }

  /** The ACI the permit names, or a refusal — the permit is the second check. */
  private recipient(to: string): string {
    const aci = normalizeServiceId(to);
    if (!aci || !isAci(aci)) {
      throw new Error(
        fmt(
          _(
            '{address} is not a Signal account id — use the id `conversations_list` shows for the chat, not a phone number',
          ),
          { address: to },
        ),
      );
    }
    if (!this.permit.addresses.some((granted) => normalizeServiceId(granted) === aci)) {
      throw new Error(
        fmt(_('sending to {address} is not granted for account {account}'), {
          address: to,
          account: this.permit.account,
        }),
      );
    }
    return aci;
  }

  private get local(): Core.ProtocolAddress {
    return this.lib.core.ProtocolAddress.new(this.account.aci, this.account.deviceId);
  }

  private get auth(): [string, string] {
    return basicAuth(`${this.account.aci}.${this.account.deviceId}`, this.account.password);
  }

  /**
   * Encrypt `content` for every device of `serviceId` and PUT it. Returns how many devices got it.
   *
   * The flush is the load-bearing part, and it happens in exactly one place: after a 2xx. Ratchet
   * state that reached the server MUST survive, or the next message to that device is
   * undecryptable for the recipient. State from a PUT that did NOT reach the server must NOT
   * survive — the session has to stay where the recipient believes it is — so every other path
   * out of here leaves the changes dirty, and `onClose` discards them.
   */
  private async deliver(
    serviceId: string,
    content: Uint8Array,
    timestamp: number,
    exclude: readonly number[] = [],
  ): Promise<number> {
    let devices = await this.devicesOf(serviceId, exclude, false);
    for (let correction = 0; ; correction++) {
      if (devices.length === 0) return 0;
      const messages: OutgoingMessageJson[] = [];
      for (const deviceId of devices) messages.push(await this.encryptFor(serviceId, deviceId, content));
      const response = await this.fetch({
        verb: 'PUT',
        path: `/v1/messages/${serviceId}?story=false`,
        headers: [this.auth, JSON_TYPE],
        body: jsonBody({ messages, timestamp, online: false, urgent: true }),
      });
      if (response.status >= 200 && response.status < 300) {
        this.store.flush();
        return devices.length;
      }
      if (response.status === 409 || response.status === 410) {
        if (correction >= MAX_CORRECTIONS) {
          throw new Error(
            _(
              "Signal kept disagreeing about the recipient's devices — nothing was sent; try again, or send it from a Signal client",
            ),
          );
        }
        devices = await this.correctDevices(serviceId, response, exclude);
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          _('Signal refused this device (unauthorized) — nothing was sent; the device may be unlinked'),
        );
      }
      if (response.status === 428) {
        throw new Error(_('Signal wants a rate-limit challenge answered — nothing was sent'));
      }
      throw new Error(
        fmt(_('Signal refused the message ({status}) — nothing was sent'), { status: statusOf(response) }),
      );
    }
  }

  private async encryptFor(
    serviceId: string,
    deviceId: number,
    content: Uint8Array,
  ): Promise<OutgoingMessageJson> {
    const S = this.lib.core;
    const address = S.ProtocolAddress.new(serviceId, deviceId);
    const ciphertext = await S.signalEncrypt(
      padPlaintext(content),
      address,
      this.local,
      this.store.sessions,
      this.store.identities,
    );
    const stored = this.store.get(NS.session, `${serviceId}.${deviceId}`);
    if (!stored) throw new Error(`no session for ${serviceId}.${deviceId} after encrypting`);
    return {
      type: this.envelopeType(ciphertext.type()),
      destinationDeviceId: deviceId,
      destinationRegistrationId: S.SessionRecord.deserialize(fromBase64(stored)).remoteRegistrationId(),
      content: toBase64(ciphertext.serialize()),
    };
  }

  /** libsignal's ciphertext type → the `Envelope.Type` the server puts on the delivered envelope. */
  private envelopeType(type: number): number {
    const T = this.lib.core.CiphertextMessageType;
    if (type === T.PreKey) return EnvelopeType.PREKEY_MESSAGE;
    if (type === T.Whisper) return EnvelopeType.DOUBLE_RATCHET;
    if (type === T.Plaintext) return EnvelopeType.PLAINTEXT_CONTENT;
    throw new Error(`libsignal produced ciphertext type ${type}, which curlew does not send`);
  }

  /**
   * The devices to encrypt for. Sessions curlew already has are used as they are — asking the
   * server for a device list on every message would be a request per send for nothing, and a
   * mismatch is what 409/410 are for. `refresh` is that correction: then the server's list wins.
   */
  private async devicesOf(
    serviceId: string,
    exclude: readonly number[],
    refresh: boolean,
  ): Promise<number[]> {
    if (!refresh) {
      const known = this.sessionDevices(serviceId, exclude);
      if (known.length > 0) return known;
    }
    return this.fetchBundles(serviceId, exclude);
  }

  /** Every device of `serviceId` this account has a session with that can still encrypt. */
  private sessionDevices(serviceId: string, exclude: readonly number[]): number[] {
    const prefix = `${serviceId}.`;
    return this.store
      .keys(NS.session)
      .filter((key) => key.startsWith(prefix))
      .map((key) => Number(key.slice(prefix.length)))
      .filter((id) => Number.isInteger(id) && id > 0 && !exclude.includes(id))
      .filter((id) => this.hasLiveSession(serviceId, id))
      .sort((a, b) => a - b);
  }

  private hasLiveSession(serviceId: string, deviceId: number): boolean {
    const stored = this.store.get(NS.session, `${serviceId}.${deviceId}`);
    if (!stored) return false;
    try {
      return this.lib.core.SessionRecord.deserialize(fromBase64(stored)).hasCurrentState();
    } catch {
      return false;
    }
  }

  /**
   * Ask for every device's pre-key bundle and start a session with each one curlew cannot already
   * write to. Returns the server's device list.
   *
   * A device with a live session keeps it: processing a bundle for it would start a second session
   * and make the next message a pre-key message for no reason.
   */
  private async fetchBundles(serviceId: string, exclude: readonly number[]): Promise<number[]> {
    const response = await this.fetch({
      verb: 'GET',
      path: `/v2/keys/${serviceId}/*`,
      headers: [this.auth, JSON_TYPE],
    });
    if (response.status === 404) {
      throw new Error(fmt(_('Signal has no account {address} — nothing was sent'), { address: serviceId }));
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        fmt(_('Signal did not hand over the keys for {address} ({status}) — nothing was sent'), {
          address: serviceId,
          status: statusOf(response),
        }),
      );
    }
    const body = parseJson<PreKeyResponseJson>(response, 'a pre-key request');
    const identityKey = this.lib.core.PublicKey.deserialize(fromBase64(body.identityKey));
    const devices: number[] = [];
    for (const bundle of body.devices ?? []) {
      if (exclude.includes(bundle.deviceId)) continue;
      devices.push(bundle.deviceId);
      if (this.hasLiveSession(serviceId, bundle.deviceId)) continue;
      await this.startSession(serviceId, identityKey, bundle);
    }
    this.refuseIdentityChange();
    if (devices.length === 0 && exclude.length === 0) {
      throw new Error(
        fmt(_('Signal lists no device for {address} — nothing was sent'), { address: serviceId }),
      );
    }
    return devices.sort((a, b) => a - b);
  }

  private async startSession(
    serviceId: string,
    identityKey: Core.PublicKey,
    bundle: DeviceBundleJson,
  ): Promise<void> {
    const S = this.lib.core;
    const signed = bundle.signedPreKey;
    const pq = bundle.pqPreKey;
    if (!signed || !pq) {
      // Both are required to start a session on this libsignal, and every registered device
      // publishes both. One missing means the device is not in a state curlew can write to.
      throw new Error(
        fmt(
          _(
            'a device of {address} publishes no usable keys, so curlew cannot start a session with it — nothing was sent',
          ),
          { address: serviceId },
        ),
      );
    }
    const preKeyBundle = S.PreKeyBundle.new(
      bundle.registrationId,
      bundle.deviceId,
      bundle.preKey ? bundle.preKey.keyId : null,
      bundle.preKey ? S.PublicKey.deserialize(fromBase64(bundle.preKey.publicKey)) : null,
      signed.keyId,
      S.PublicKey.deserialize(fromBase64(signed.publicKey)),
      fromBase64(signed.signature),
      identityKey,
      pq.keyId,
      S.KEMPublicKey.deserialize(fromBase64(pq.publicKey)),
      fromBase64(pq.signature),
    );
    await S.processPreKeyBundle(
      preKeyBundle,
      S.ProtocolAddress.new(serviceId, bundle.deviceId),
      this.local,
      this.store.sessions,
      this.store.identities,
    );
  }

  /**
   * Refuse when a safety number changed as part of THIS send.
   *
   * The receive path accepts every identity (see `isTrustedIdentity`): a message already sent
   * cannot be unsent, so refusing to read it would only hide it. Sending is the other direction —
   * a changed key means the next message would go to a device the user has not confirmed, and
   * that is exactly the case where "ask first" is the whole point of a safety number.
   *
   * The new key is flushed before the refusal, so the explicit retry IS the acknowledgement: the
   * stored key is then the new one, no change is detected, and the message goes out.
   */
  private refuseIdentityChange(): void {
    const changed = this.store.takeIdentityChanges();
    if (changed.length === 0) return;
    this.store.flush();
    throw new Error(
      fmt(
        _(
          'the safety number of {address} changed — nothing was sent; check it with them, then send again to accept the new one',
        ),
        { address: changed.map((change) => change.aci).join(', ') },
      ),
    );
  }

  /**
   * A 409 or 410 → the device list to send to instead.
   *
   * 409 names devices curlew missed (`missingDevices`) and devices that are gone
   * (`extraDevices`); 410 names sessions the recipient replaced (`staleDevices`). A session that
   * is gone or stale is forgotten, and the server's list is then read fresh: after a mismatch it
   * is the only list that is right, and one request for all devices costs less than one each.
   */
  private async correctDevices(
    serviceId: string,
    response: ChatResponseLike,
    exclude: readonly number[],
  ): Promise<number[]> {
    const body = parseJson<MismatchJson>(response, 'a message');
    const gone = [...(body.extraDevices ?? []), ...(body.staleDevices ?? [])];
    for (const deviceId of gone) this.store.set(NS.session, `${serviceId}.${deviceId}`, null);
    if (gone.length === 0 && (body.missingDevices ?? []).length === 0) {
      throw new Error(
        fmt(_('Signal reported a device mismatch ({status}) without naming a device — nothing was sent'), {
          status: statusOf(response),
        }),
      );
    }
    return this.devicesOf(serviceId, exclude, true);
  }
}
