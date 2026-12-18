/**
 * Sending into a Signal group: the sender-key half of the send path (ADR 0024).
 *
 * A group message is NOT a message per recipient. It is one ciphertext on a chain of this
 * device's own — a "sender key" — handed out once per member device in a `SenderKeyDistributionMessage`
 * (SKDM), and then delivered to every device at once through a single multi-recipient envelope.
 * Ported in shape from Signal-Desktop (`ts/util/sendToGroup.ts`, `ts/textsecure/WebAPI.ts`
 * `sendWithSenderKey`; Copyright Signal Messenger, LLC, AGPL-3.0-only); the cryptography is
 * libsignal's.
 *
 * Four things have to line up, and each is its own step here:
 *
 * 1. **the chain.** One distribution id (a UUID) per group, kept in the session file with the
 *    member list it was created for and the devices that already hold it. A member LEAVING forces
 *    a new chain: the old one is a key they still have, and a message they must not read may not
 *    ride on it. A member joining does not — they are simply handed the current chain.
 * 2. **the distribution.** Every member device that does not hold the chain gets the SKDM as an
 *    ordinary 1:1 message first (`Content.senderKeyDistributionMessage`, content hint `Implicit`:
 *    it is protocol plumbing, not something to show). Only after that is the group message sent,
 *    so nobody receives a sender-key message for a chain they cannot open.
 * 3. **the sealed-sender wrapper.** A multi-recipient envelope is unidentified by construction, so
 *    it needs a delivery sender certificate (`GET /v1/certificate/delivery`) — the first thing in
 *    curlew that does. It is cached in the session file until it expires.
 * 4. **the authorisation.** The chat server takes a multi-recipient send on an UNAUTHENTICATED
 *    connection and wants proof the sender is in a group with every recipient. The modern proof is
 *    a group-send endorsement: the group service issues one per member alongside the group itself,
 *    and the combined "everyone but me" endorsement becomes the `Group-Send-Token` header. The
 *    older proof is each recipient's unidentified-access key, which needs their profile keys —
 *    which curlew does not sync, which is why this path is the endorsement one.
 *
 * What stays out: a group curlew has never seen a message in (no master key, so nothing to ask the
 * group service about), changing a group, and sending to the member list of a group this account
 * has left — the group service answers 403 for that and the send is refused rather than guessed at.
 */

import { _, fmt } from '@curlew/protocol';
import type * as Core from '@signalapp/libsignal-client';
import { SIGNAL_SERVER_PUBLIC_PARAMS_BASE64 } from './constants.ts';
import { random } from './crypto.ts';
import type { ChatFetch, ChatResponseLike } from './guard.ts';
import type { SignalLib } from './lib.ts';
import { fromBase64, NS, type DeviceAccount, type SignalProtocolStore, toBase64 } from './protocol-store.ts';
import { padPlaintext } from './schema.ts';

/** How many times a device mismatch may send the multi-recipient message again. */
const MAX_CORRECTIONS = 3;

/** A certificate is replaced this long before it actually expires, so a send never races it. */
const CERT_MARGIN_MS = 60 * 60 * 1000;

/** The one key of `NS.senderCert`: this device's delivery certificate, base64. */
const CERT_KEY = 'delivery';

/** The body type the chat server reads a multi-recipient envelope as. */
const MRM_TYPE: [string, string] = ['Content-Type', 'application/vnd.signal-messenger.mrm'];

/** What the group service said about one group, as a send needs it. */
export interface GroupSendState {
  /** The group's public id — the bytes the chat id is the base64 of. */
  groupId: Uint8Array;
  /** The key everything about the group is derived from; from the session file, never the network. */
  masterKey: Uint8Array;
  /** The revision the group service answered with, written into the message's group context. */
  revision: number | null;
  /**
   * Every member's ACI, in the ORDER the group proto listed them. The order is load-bearing: the
   * endorsements come back in it, and reading them in another order fails verification.
   */
  members: readonly string[];
  /** `GroupSendEndorsementsResponse` as the group service issued it; null when it issued none. */
  endorsements: Uint8Array | null;
}

/** The per-group sender-key bookkeeping, as the session file holds it. Short keys: it is written often. */
interface ChainRecord {
  /** The distribution id of the chain this device sends this group's messages on (a UUID). */
  d: string;
  /** `<aci>.<deviceId>` of every device that has been handed this chain's distribution message. */
  s: string[];
  /** The member ACIs the chain was created for — a member leaving forces a new one. */
  m: string[];
}

/** One device of one member: what a multi-recipient envelope is addressed to. */
interface DeviceAddress {
  aci: string;
  deviceId: number;
}

/** What the chat server names when it disagrees about a recipient's devices. */
interface MultiRecipientMismatch {
  uuid?: string;
  devices?: { missingDevices?: number[]; extraDevices?: number[]; staleDevices?: number[] };
}

/** What `GroupSender` borrows from the 1:1 send path rather than building a second copy of. */
export interface GroupSendDeps {
  lib: SignalLib;
  store: SignalProtocolStore;
  account: DeviceAccount;
  /** The authenticated send connection, behind the per-permit gate. */
  fetch: ChatFetch;
  /** The unauthenticated connection the multi-recipient PUT leaves on; opened on first use. */
  openMultiRecipient: () => Promise<{ fetch: ChatFetch; close(): Promise<void> }>;
  /** Every device of one member, starting a session where there is none (`SignalSender.devicesOf`). */
  devicesOf: (aci: string, refresh: boolean) => Promise<number[]>;
  /** Deliver one `Content` to one service id, 1:1, as `SignalSender.deliver` does. */
  deliver: (aci: string, content: Uint8Array, timestamp: number) => Promise<number>;
  /** Encode `Content { senderKeyDistributionMessage }` for one SKDM. */
  encodeDistribution: (message: Uint8Array) => Uint8Array;
  /** Refuse the send when a safety number changed while resolving devices. */
  checkIdentities: () => void;
  /** Signal's production parameters by default; a test that plays the group service passes its own. */
  serverPublicParams?: Uint8Array;
  now?: () => number;
}

/** A UUID v4 from 16 random bytes — the form libsignal takes a distribution id in. */
function randomUuid(): string {
  const bytes = random(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function statusOf(response: ChatResponseLike): string {
  return `HTTP ${response.status}`;
}

export class GroupSendPath {
  private readonly deps: GroupSendDeps;
  private readonly serverParams: Uint8Array;

  constructor(deps: GroupSendDeps) {
    this.deps = deps;
    this.serverParams = deps.serverPublicParams ?? fromBase64(SIGNAL_SERVER_PUBLIC_PARAMS_BASE64);
  }

  private get now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get local(): Core.ProtocolAddress {
    const { lib, account } = this.deps;
    return lib.core.ProtocolAddress.new(account.aci, account.deviceId);
  }

  /**
   * Send one `Content` into the group. Returns how many devices it went to.
   *
   * The order is the whole safety argument, and it holds for every attempt: distribute the chain,
   * then encrypt on it, then send. A failure in the distribution step means nothing was sent to
   * anybody, which is what the caller reports.
   *
   * The ciphertext is made INSIDE the loop, because a correction can hand the chain out again: a
   * distribution message carries the chain at its current iteration, so a device that is given one
   * cannot read a message encrypted before it. Re-encrypting after every re-distribution keeps the
   * message's counter at or after what every device was just handed.
   */
  async send(chatId: string, state: GroupSendState, content: Uint8Array, timestamp: number): Promise<number> {
    const members = this.others(state);
    if (members.length === 0) {
      throw new Error(_('this Signal group lists nobody but you — nothing was sent'));
    }
    const chain = this.chainFor(chatId, state);
    let devices = await this.devicesFor(members, false);
    this.deps.checkIdentities();
    // Members the server says have no account any more: sent around, never to.
    const unregistered = new Set<string>();

    for (let correction = 0; ; correction++) {
      await this.distribute(chatId, chain, devices, timestamp);
      const ciphertext = await this.encrypt(chain.d, content);
      const envelope = await this.seal(state, ciphertext, devices);
      const response = await this.put(state, devices, envelope, timestamp, unregistered);
      if (response.status >= 200 && response.status < 300) {
        this.deps.store.flush();
        return devices.length;
      }
      if (response.status === 409 || response.status === 410) {
        if (correction >= MAX_CORRECTIONS) {
          throw new Error(
            _(
              "Signal kept disagreeing about the group members' devices — nothing was sent; try again, or send it from a Signal client",
            ),
          );
        }
        // A device that appeared since the chain was handed out holds no sender key yet; the next
        // turn of the loop distributes to it before it encrypts.
        devices = (await this.correct(members, response)).filter(
          (device) => !unregistered.has(device.aci.toLowerCase()),
        );
        this.deps.checkIdentities();
        continue;
      }
      if (response.status === 404) {
        // A member whose account is gone (a number that was deleted or re-registered elsewhere):
        // Signal answers 404 and names them. They cannot receive anything, so the message goes to
        // everybody else, as Signal-Desktop does; a 404 that names nobody new is a plain refusal.
        const gone = this.unregisteredIn(response, members).filter((aci) => !unregistered.has(aci));
        if (gone.length > 0 && correction < MAX_CORRECTIONS + members.length) {
          for (const aci of gone) unregistered.add(aci);
          devices = devices.filter((device) => !unregistered.has(device.aci.toLowerCase()));
          if (devices.length === 0) {
            throw new Error(_('nobody else in this Signal group has an account any more — nothing was sent'));
          }
          continue;
        }
      }
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          _(
            'Signal refused the group send: this account may no longer be a member of the group — nothing was sent',
          ),
        );
      }
      throw new Error(
        fmt(_('Signal refused the group message ({status}) — nothing was sent'), {
          status: statusOf(response),
        }),
      );
    }
  }

  /** The members (lower-case ACIs) a 404 names as unregistered, limited to ones this send addressed. */
  private unregisteredIn(response: ChatResponseLike, members: readonly string[]): string[] {
    let named: unknown;
    try {
      named = (JSON.parse(new TextDecoder().decode(response.body ?? new Uint8Array())) as { uuids404?: unknown })
        .uuids404;
    } catch {
      return [];
    }
    if (!Array.isArray(named)) return [];
    const ours = new Set(members.map((aci) => aci.toLowerCase()));
    return named.map((id) => String(id).toLowerCase()).filter((id) => ours.has(id));
  }

  /** The group's members except this account — who a message actually goes to. */
  private others(state: GroupSendState): string[] {
    const own = this.deps.account.aci.toLowerCase();
    return state.members.filter((aci) => aci.toLowerCase() !== own);
  }

  // ── the chain ──

  private chainKey(chatId: string): string {
    return chatId;
  }

  private readChain(chatId: string): ChainRecord | null {
    const raw = this.deps.store.get(NS.groupSender, this.chainKey(chatId));
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<ChainRecord>;
      if (typeof parsed.d !== 'string' || !parsed.d) return null;
      return {
        d: parsed.d,
        s: Array.isArray(parsed.s) ? parsed.s.map(String) : [],
        m: Array.isArray(parsed.m) ? parsed.m.map(String) : [],
      };
    } catch {
      return null;
    }
  }

  private writeChain(chatId: string, chain: ChainRecord): void {
    this.deps.store.set(NS.groupSender, this.chainKey(chatId), JSON.stringify(chain));
  }

  /**
   * The chain this group's messages go out on, started or rotated as the membership demands.
   *
   * Rotation is the security-relevant case and it is deliberately one-directional: a member who
   * is GONE still holds the old chain key, and every later message on it would be readable to
   * them, so the chain is thrown away and a fresh one distributed. Someone joining changes
   * nothing about the messages already sent, so they just get the current chain.
   */
  private chainFor(chatId: string, state: GroupSendState): ChainRecord {
    const members = this.others(state)
      .map((aci) => aci.toLowerCase())
      .sort();
    const existing = this.readChain(chatId);
    const known = new Set(members);
    const left = existing?.m.some((aci) => !known.has(aci.toLowerCase())) ?? false;
    if (existing && !left) {
      // The record is rewritten with the current membership so a later join does not look like a leave.
      const chain: ChainRecord = { d: existing.d, s: existing.s, m: members };
      this.writeChain(chatId, chain);
      return chain;
    }
    if (existing) this.forgetChain(chatId, existing.d);
    const chain: ChainRecord = { d: randomUuid(), s: [], m: members };
    this.writeChain(chatId, chain);
    return chain;
  }

  /** Drop the sender-key record of a chain this device will not send on again. */
  private forgetChain(chatId: string, distributionId: string): void {
    const { store, account } = this.deps;
    store.set(NS.senderKey, `${account.aci}.${account.deviceId}::${distributionId}`, null);
  }

  /** Hand the chain's distribution message to every device that does not hold it yet. */
  private async distribute(
    chatId: string,
    chain: ChainRecord,
    devices: readonly DeviceAddress[],
    timestamp: number,
  ): Promise<void> {
    const held = new Set(chain.s);
    const todo = devices.filter((device) => !held.has(`${device.aci}.${device.deviceId}`));
    if (todo.length === 0) return;
    const S = this.deps.lib.core;
    const skdm = await S.SenderKeyDistributionMessage.create(this.local, chain.d, this.deps.store.senderKeys);
    const content = this.deps.encodeDistribution(skdm.serialize());
    // One 1:1 message per MEMBER, not per device: `deliver` fans out to every device it knows,
    // which is exactly the set that needs the chain.
    const perMember = new Map<string, DeviceAddress[]>();
    for (const device of todo) {
      const list = perMember.get(device.aci) ?? [];
      list.push(device);
      perMember.set(device.aci, list);
    }
    for (const [aci, members] of perMember) {
      await this.deps.deliver(aci, content, timestamp);
      for (const device of members) chain.s.push(`${device.aci}.${device.deviceId}`);
      void aci;
    }
    this.writeChain(chatId, chain);
  }

  // ── the devices ──

  private async devicesFor(members: readonly string[], refresh: boolean): Promise<DeviceAddress[]> {
    const out: DeviceAddress[] = [];
    for (const aci of members) {
      for (const deviceId of await this.deps.devicesOf(aci, refresh)) out.push({ aci, deviceId });
    }
    if (out.length === 0) {
      throw new Error(_('Signal lists no device for anyone in this group — nothing was sent'));
    }
    return out;
  }

  /**
   * A 409 or 410 from the multi-recipient endpoint → the device list to send to instead.
   *
   * The body is one entry per recipient the server disagreed about; a session that is gone or
   * stale is forgotten, and the device lists are then read fresh from the server, which after a
   * mismatch is the only list that is right.
   */
  private async correct(members: readonly string[], response: ChatResponseLike): Promise<DeviceAddress[]> {
    let body: MultiRecipientMismatch[];
    try {
      body = JSON.parse(
        new TextDecoder().decode(response.body ?? new Uint8Array()),
      ) as MultiRecipientMismatch[];
    } catch {
      throw new Error(
        fmt(
          _('Signal reported a device mismatch ({status}) in a form curlew cannot read — nothing was sent'),
          {
            status: statusOf(response),
          },
        ),
      );
    }
    const entries = Array.isArray(body) ? body : [];
    let named = 0;
    for (const entry of entries) {
      const aci = entry.uuid;
      if (!aci) continue;
      const gone = [...(entry.devices?.extraDevices ?? []), ...(entry.devices?.staleDevices ?? [])];
      named += gone.length + (entry.devices?.missingDevices ?? []).length;
      for (const deviceId of gone) this.deps.store.set(NS.session, `${aci}.${deviceId}`, null);
    }
    if (named === 0) {
      throw new Error(
        fmt(_('Signal reported a device mismatch ({status}) without naming a device — nothing was sent'), {
          status: statusOf(response),
        }),
      );
    }
    return this.devicesFor(members, true);
  }

  // ── the ciphertext ──

  /** The sender-key ciphertext of this message — one for the whole group, whatever the device count. */
  private async encrypt(distributionId: string, content: Uint8Array): Promise<Core.CiphertextMessage> {
    const S = this.deps.lib.core;
    const ciphertext = await S.groupEncrypt(
      this.local,
      distributionId,
      this.deps.store.senderKeys,
      padPlaintext(content),
    );
    if (ciphertext.type() !== S.CiphertextMessageType.SenderKey) {
      throw new Error(`libsignal produced ciphertext type ${ciphertext.type()} for a group message`);
    }
    return ciphertext;
  }

  /** The sealed-sender envelope for every device at once, naming the group it belongs to. */
  private async seal(
    state: GroupSendState,
    ciphertext: Core.CiphertextMessage,
    devices: readonly DeviceAddress[],
  ): Promise<Uint8Array> {
    const S = this.deps.lib.core;
    const certificate = await this.certificate();
    const usmc = S.UnidentifiedSenderMessageContent.new(
      ciphertext,
      certificate,
      // Resendable: a recipient who could not open it may ask for it again, which is what makes a
      // missed sender key recoverable rather than a silently lost message.
      S.ContentHint.Resendable,
      state.groupId as Uint8Array<ArrayBuffer>,
    );
    return S.sealedSenderMultiRecipientEncrypt({
      content: usmc,
      recipients: devices.map((device) => S.ProtocolAddress.new(device.aci, device.deviceId)),
      identityStore: this.deps.store.identities,
      sessionStore: this.deps.store.sessions,
    });
  }

  /**
   * `PUT /v1/messages/multi_recipient` on the unauthenticated connection, with the group-send token.
   * The path is the one libsignal's own chat API sends to; any other path is a plain 404 that names
   * nobody, which looked like a refusal of the group (#625 lived on `/v1/multi_recipient_message`).
   */
  private async put(
    state: GroupSendState,
    devices: readonly DeviceAddress[],
    envelope: Uint8Array,
    timestamp: number,
    unregistered: ReadonlySet<string>,
  ): Promise<ChatResponseLike> {
    const token = this.token(state, devices, unregistered);
    const channel = await this.deps.openMultiRecipient();
    try {
      return await channel.fetch({
        verb: 'PUT',
        path: `/v1/messages/multi_recipient?ts=${timestamp}&online=false&urgent=true&story=false`,
        headers: [['Group-Send-Token', token], MRM_TYPE],
        body: envelope,
      });
    } finally {
      await channel.close().catch(() => undefined);
    }
  }

  /**
   * The `Group-Send-Token` header: proof this account is in a group with every recipient, without
   * naming the group and without needing anybody's profile key.
   *
   * The endorsements come back in the order the group service listed the members, so they are read
   * in exactly that order; the combined endorsement is "everyone but me", which is the recipient
   * set of a group send by construction. A recipient the endorsements do not cover would make the
   * token invalid at the server, so the mismatch is caught here instead.
   */
  private token(
    state: GroupSendState,
    devices: readonly DeviceAddress[],
    unregistered: ReadonlySet<string>,
  ): string {
    const { lib, account } = this.deps;
    if (!state.endorsements) {
      throw new Error(
        _(
          'Signal issued no send authorisation for this group, so curlew cannot send into it — send it from a Signal client',
        ),
      );
    }
    const secret = lib.zk.GroupSecretParams.deriveFromMasterKey(
      new lib.zk.GroupMasterKey(state.masterKey as Uint8Array<ArrayBuffer>),
    );
    const endorsed = new Set(this.others(state).map((aci) => aci.toLowerCase()));
    for (const device of devices) {
      if (!endorsed.has(device.aci.toLowerCase())) {
        throw new Error(_('a device of this group belongs to nobody the group lists — nothing was sent'));
      }
    }
    const response = new lib.zk.GroupSendEndorsementsResponse(state.endorsements as Uint8Array<ArrayBuffer>);
    const received = response.receiveWithServiceIds(
      state.members.map((aci) => lib.core.Aci.fromUuid(aci)),
      lib.core.Aci.fromUuid(account.aci),
      secret,
      new lib.zk.ServerPublicParams(this.serverParams as Uint8Array<ArrayBuffer>),
      new Date(this.now),
    );
    // The combined endorsement covers everyone but this account; a member left out of the send is
    // taken out of it, or the server would reject a token for people the envelope does not name.
    let combined = received.combinedEndorsement;
    state.members.forEach((aci, at) => {
      if (unregistered.has(aci.toLowerCase())) combined = combined.byRemoving(received.endorsements[at]);
    });
    const full = combined.toFullToken(secret, response.getExpiration());
    return toBase64(full.serialize());
  }

  // ── the sender certificate ──

  /**
   * This device's delivery certificate: who the recipient sees a sealed-sender message as from.
   *
   * Cached in the session file and replaced an hour before it expires — a certificate lasts a day,
   * and fetching one per message would be a request per send for nothing.
   */
  private async certificate(): Promise<Core.SenderCertificate> {
    const S = this.deps.lib.core;
    const stored = this.deps.store.get(NS.senderCert, CERT_KEY);
    if (stored) {
      try {
        const cached = S.SenderCertificate.deserialize(fromBase64(stored));
        if (cached.expiration() - CERT_MARGIN_MS > this.now) return cached;
      } catch {
        // A certificate that does not parse is replaced, not reported: the fetch below is the fix.
      }
    }
    const response = await this.deps.fetch({
      verb: 'GET',
      path: '/v1/certificate/delivery?includeE164=false',
      headers: [['Accept', 'application/json']],
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        fmt(_('Signal did not hand over a sending certificate ({status}) — nothing was sent'), {
          status: statusOf(response),
        }),
      );
    }
    let base64: unknown;
    try {
      base64 = (
        JSON.parse(new TextDecoder().decode(response.body ?? new Uint8Array())) as { certificate?: unknown }
      ).certificate;
    } catch {
      base64 = undefined;
    }
    if (typeof base64 !== 'string' || base64 === '') {
      throw new Error(
        _('Signal answered the certificate request with something curlew cannot read — nothing was sent'),
      );
    }
    const certificate = S.SenderCertificate.deserialize(fromBase64(base64));
    this.deps.store.set(NS.senderCert, CERT_KEY, base64);
    return certificate;
  }
}
