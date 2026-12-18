import { describe, expect, it } from '@gjsify/unit';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  type ChatFetch,
  type ChatRequestLike,
  type ChatResponseLike,
  type Content,
  decodeContent,
  fromBase64,
  GroupMembers,
  GroupNames,
  groupsFetch,
  multiRecipientFetch,
  multiRecipientRefusal,
  NS,
  ProtoWriter,
  rememberGroupKey,
  sendRefusal,
  type SignalBackendOptions,
  type StorageRequest,
  type StorageResponse,
  toBase64,
  unpadPlaintext,
} from '@curlew/signal';
import * as Signal from '@signalapp/libsignal-client';
// Not re-exported from the package index, and marked "for testing only" there — which is what this
// is: the chat server's half of a multi-recipient send, splitting one envelope per recipient.
import SealedSenderMultiRecipientMessage, {
  type Recipient,
} from '@signalapp/libsignal-client/dist/SealedSenderMultiRecipientMessage.js';

import {
  Contact,
  grant,
  label,
  ownIdentityKey,
  reasonOf,
  refused,
  type Rig,
  send,
  type SendServer,
  withRig,
  withSession,
} from './send-world.ts';
import type { Party } from './stores.ts';
import {
  ALICE_ACI,
  CAROL_ACI,
  groupIdOf,
  LIB,
  OUR_DEVICE,
  OWN_ACI,
  OWN_PNI,
  type TrustRoot,
} from './world.ts';

/**
 * Sending into a Signal group (ADR 0024): the sender key, who it is handed to, the one sealed
 * envelope it rides out in, and the proof the chat server takes instead of credentials.
 *
 * Nothing here is scripted. The group service is libsignal's own SERVER operations — a group
 * credential is really issued, a presentation really verified, the member list really encrypted to
 * the group, and the send endorsements really signed — and the chat server's multi-recipient half
 * really verifies the `Group-Send-Token` and really splits the envelope per recipient, which every
 * member device then really decrypts with the sender key it was handed. So "the group got it" means
 * every member could read it, and a wrong member list, a missing distribution, a chain a departed
 * member still holds or a token for the wrong people fails here.
 *
 * Everything is synthetic: random keys, a made-up group, three made-up people. No real Signal
 * account, group or server is touched.
 */

const DAY_SECONDS = 86_400;
const DAY_MS = 86_400_000;

const toB64 = (bytes: Uint8Array): string => toBase64(bytes);
const unhex = (hex: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(hex.match(/../g) ?? [], (byte) => parseInt(byte, 16));

const json = (status: number, value: unknown): ChatResponseLike => ({
  status,
  body: new TextEncoder().encode(JSON.stringify(value)),
});

/** One group as the group service holds it. `members` lists every ACI, this account's included. */
interface GroupRoom {
  masterKey: Uint8Array<ArrayBuffer>;
  title: string;
  revision: number;
  members: string[];
  /** Off: a group the service issues no send authorisation for, which curlew may not send into. */
  endorse: boolean;
  /** Off: a group this account has left — the service answers 403 and there is nothing to read. */
  member: boolean;
}

/**
 * Signal's group service, as a SEND reaches it: the day's credentials on the chat connection and
 * `GET /v2/groups` on the storage host, which answers the group AND the send endorsements.
 */
class GroupService {
  readonly secret = LIB.zk.ServerSecretParams.generate();
  private readonly ops = new LIB.zk.ServerZkAuthOperations(this.secret);
  private readonly rooms = new Map<string, GroupRoom>();
  readonly storageRequests: StorageRequest[] = [];

  publicParams(): Uint8Array {
    return this.secret.getPublicParams().serialize();
  }

  add(title: string, members: readonly string[]): GroupRoom {
    const masterKey = crypto.getRandomValues(new Uint8Array(32)) as Uint8Array<ArrayBuffer>;
    const room: GroupRoom = {
      masterKey,
      title,
      revision: 7,
      members: [...members],
      endorse: true,
      member: true,
    };
    this.rooms.set(toB64(this.publicOf(masterKey).serialize()), room);
    return room;
  }

  /** The chat id the index holds this group under, which is also the grant's target. */
  chatIdOf(room: GroupRoom): string {
    return `group:${toBase64(groupIdOf(room.masterKey))}`;
  }

  private secretOf(masterKey: Uint8Array<ArrayBuffer>) {
    return LIB.zk.GroupSecretParams.deriveFromMasterKey(new LIB.zk.GroupMasterKey(masterKey));
  }

  private publicOf(masterKey: Uint8Array<ArrayBuffer>) {
    return this.secretOf(masterKey).getPublicParams();
  }

  /**
   * When the endorsements expire. Day-aligned, because libsignal refuses to derive a key for an
   * expiration that is not — an unaligned one would fingerprint the issuing server.
   */
  expiration(): Date {
    return new Date((Math.floor(Date.now() / DAY_MS) + 2) * DAY_MS);
  }

  /** The key the endorsements of that expiration were signed with — the server's half of a token. */
  keyPairFor(expiration: Date) {
    return LIB.zk.GroupSendDerivedKeyPair.forExpiration(expiration, this.secret);
  }

  /** `GET /v1/certificate/auth/group`: the day's group credentials, really issued. */
  readonly chat: ChatFetch = async (request) => {
    const match = /redemptionStartSeconds=(\d+)/.exec(request.path);
    if (!match) return { status: 404 };
    const start = Number(match[1]);
    const credentials = [0, 1, 2].map((i) => ({
      redemptionTime: start + i * DAY_SECONDS,
      credential: toB64(
        this.ops
          .issueAuthCredentialWithPniZkc(
            LIB.core.Aci.fromUuid(OWN_ACI),
            LIB.core.Pni.fromUuid(OWN_PNI),
            start + i * DAY_SECONDS,
          )
          .serialize(),
      ),
    }));
    return {
      status: 200,
      body: new TextEncoder().encode(JSON.stringify({ credentials, pni: `PNI:${OWN_PNI}` })),
    };
  };

  /**
   * `GET /v2/groups`: one `GroupResponse` — the group in field 1, the endorsements in field 2.
   *
   * The presentation is verified, so the request has to be one a real server accepts. The member
   * ids are `UuidCiphertext`s encrypted to the group, and the endorsements are issued over exactly
   * those ciphertexts in exactly that order, which is what makes the order load-bearing.
   */
  readonly storage = async (request: StorageRequest): Promise<StorageResponse> => {
    this.storageRequests.push(request);
    const auth = request.headers.find(([name]) => name === 'Authorization')?.[1] ?? '';
    const [user, password] = atob(auth.replace(/^Basic /, '')).split(':');
    const publicParams = new LIB.zk.GroupPublicParams(unhex(user));
    this.ops.verifyAuthCredentialPresentation(
      publicParams,
      new LIB.zk.AuthCredentialPresentation(unhex(password)),
    );
    const room = this.rooms.get(toB64(publicParams.serialize()));
    if (!room || !room.member) return { status: 403, body: new Uint8Array() };

    const cipher = new LIB.zk.ClientZkGroupCipher(this.secretOf(room.masterKey));
    const group = new ProtoWriter()
      .bytes(2, cipher.encryptBlob(new ProtoWriter().string(1, room.title).finish()))
      .uint(6, room.revision);
    const ciphertexts = room.members.map((aci) => cipher.encryptServiceId(LIB.core.Aci.fromUuid(aci)));
    // `Member { userId = 1, role = 2 }`; role 2 is DEFAULT, which every full member has.
    for (const id of ciphertexts) {
      group.message(7, new ProtoWriter().bytes(1, id.serialize()).uint(2, 2));
    }

    const response = new ProtoWriter().message(1, group);
    if (room.endorse) {
      const expiration = this.expiration();
      response.bytes(
        2,
        LIB.zk.GroupSendEndorsementsResponse.issue(ciphertexts, this.keyPairFor(expiration)).serialize(),
      );
    }
    return { status: 200, body: response.finish() };
  };

  /** The member-list source a backend is built with: the real reader over this fake service. */
  source(): NonNullable<SignalBackendOptions['membership']> {
    return (account, lib) =>
      new GroupNames({
        lib,
        account,
        openChannel: async () => ({ fetch: groupsFetch(this.chat), close: async () => undefined }),
        storage: this.storage,
        serverPublicParams: this.publicParams(),
      }).membershipOf;
  }
}

/** What one member device read out of the one group envelope. */
interface GroupDelivered {
  to: string;
  /** The group the sealed wrapper names — `null` would make it a message from nowhere. */
  groupId: string | null;
  contentHint: number;
  /** Who the recipient sees it as from, out of the delivery certificate. */
  sender: string;
  content: Content;
}

/** What the chat server names when it disagrees about a recipient's devices. */
interface Mismatch {
  uuid: string;
  devices: { missingDevices?: number[]; extraDevices?: number[]; staleDevices?: number[] };
}

/**
 * The chat server's multi-recipient half: `PUT /v1/messages/multi_recipient` on a connection that
 * carries no credentials at all.
 *
 * It does what the real one does, in the order the real one does it: verify the `Group-Send-Token`
 * against the endorsements the group service issued, split the envelope per recipient, check the
 * addressed devices against the ones it lists, and hand each device its copy. The device list is
 * DERIVED from the same contacts the 1:1 server answers pre-keys from, so a fan-out that misses a
 * device is a 409 here rather than a green test.
 */
class MultiRecipientServer {
  readonly requests: Array<{ path: string; token: string; recipients: string[] }> = [];
  readonly delivered: GroupDelivered[] = [];
  /** Answers the next PUT 409 with these entries instead, once. */
  mismatch: Mismatch[] | null = null;
  /** Answers EVERY PUT 409 with these entries — a server that never agrees. */
  alwaysMismatch: Mismatch[] | null = null;
  /** A raw failure status for the next PUT, once. */
  status: number | null = null;
  /** Set to answer a 409 whose body names no device at all. */
  emptyMismatch = false;
  /** Accounts the server no longer knows: a PUT addressing one is a 404 that names it. */
  unregistered: string[] = [];
  /** Answer the next PUT 404 with no body at all, once. */
  bareNotFound = false;

  constructor(
    private readonly service: GroupService,
    private readonly server: SendServer,
    private readonly trust: TrustRoot,
  ) {}

  channel(): NonNullable<SignalBackendOptions['multiRecipientChannel']> {
    return async () => ({
      fetch: multiRecipientFetch((request) => this.answer(request)),
      close: async () => undefined,
    });
  }

  private async answer(request: ChatRequestLike): Promise<ChatResponseLike> {
    const token = request.headers.find(([name]) => name === 'Group-Send-Token')?.[1] ?? '';
    const message = new SealedSenderMultiRecipientMessage(
      (request.body ?? new Uint8Array()) as Uint8Array<ArrayBuffer>,
    );
    const recipients = message.recipientsByServiceIdString();
    this.requests.push({ path: request.path, token, recipients: Object.keys(recipients) });

    this.verify(token, Object.keys(recipients));

    if (this.status !== null) {
      const status = this.status;
      this.status = null;
      return { status };
    }
    if (this.bareNotFound) {
      this.bareNotFound = false;
      return { status: 404 };
    }
    const gone = Object.keys(recipients).filter((id) => this.unregistered.includes(id));
    if (gone.length > 0) return json(404, { uuids404: gone });
    if (this.emptyMismatch) {
      this.emptyMismatch = false;
      return json(409, [{ uuid: ALICE_ACI, devices: {} }]);
    }
    if (this.alwaysMismatch) return json(409, this.alwaysMismatch);
    if (this.mismatch) {
      const body = this.mismatch;
      this.mismatch = null;
      return json(409, body);
    }

    for (const [serviceId, recipient] of Object.entries(recipients)) {
      const contact = this.server.contacts.get(serviceId);
      if (!contact) {
        return json(409, [{ uuid: serviceId, devices: { extraDevices: recipient.deviceIds } }]);
      }
      const expected = contact.ordered().map((party) => party.address.deviceId());
      const missingDevices = expected.filter((id) => !recipient.deviceIds.includes(id));
      const extraDevices = recipient.deviceIds.filter((id) => !expected.includes(id));
      if (missingDevices.length > 0 || extraDevices.length > 0) {
        return json(409, [{ uuid: serviceId, devices: { missingDevices, extraDevices } }]);
      }
      // The registration ids ride along in the envelope and are what a server routes on: a wrong
      // one is a message delivered to a device that cannot open it.
      recipient.deviceIds.forEach((deviceId, at) => {
        const party = contact.devices.get(deviceId)!;
        if (recipient.registrationIds[at] !== party.identity.registrationId) {
          throw new Error(`registration id ${recipient.registrationIds[at]} for ${serviceId}.${deviceId}`);
        }
      });

      const payload = message.messageForRecipient(recipient as Recipient);
      for (const deviceId of recipient.deviceIds) {
        this.delivered.push(await this.open(serviceId, contact.devices.get(deviceId)!, payload));
      }
    }
    return json(200, {});
  }

  /**
   * The server's side of the authorisation: the token has to be an endorsement of exactly these
   * recipients, signed by the key of its own expiration. Nothing about the group is named.
   */
  private verify(token: string, recipients: readonly string[]): void {
    const full = new LIB.zk.GroupSendFullToken(fromBase64(token) as Uint8Array<ArrayBuffer>);
    full.verify(
      recipients.map((id) => LIB.core.ServiceId.parseFromServiceIdString(id)),
      this.service.keyPairFor(full.getExpiration()),
    );
  }

  /** One device's copy, opened the way a client opens a sealed sender-key message. */
  private async open(serviceId: string, party: Party, payload: Uint8Array): Promise<GroupDelivered> {
    const usmc = await Signal.sealedSenderDecryptToUsmc(payload as Uint8Array<ArrayBuffer>, party.identity);
    if (usmc.msgType() !== Signal.CiphertextMessageType.SenderKey) {
      throw new Error(`a group envelope carried ciphertext type ${usmc.msgType()}`);
    }
    const certificate = usmc.senderCertificate();
    if (!certificate.validate(this.trust.root.getPublicKey(), Date.now())) {
      throw new Error('the delivery certificate was not signed by the trust root');
    }
    const groupId = usmc.groupId();
    const padded = await Signal.groupDecrypt(
      Signal.ProtocolAddress.new(certificate.senderUuid(), certificate.senderDeviceId()),
      party.senderKeys,
      usmc.contents(),
    );
    return {
      to: label(serviceId, party.address.deviceId()),
      groupId: groupId ? toBase64(groupId) : null,
      contentHint: usmc.contentHint(),
      sender: `${certificate.senderUuid()}.${certificate.senderDeviceId()}`,
      content: decodeContent(unpadPlaintext(padded)),
    };
  }
}

interface GroupRig extends Rig {
  service: GroupService;
  mrm: MultiRecipientServer;
  carol: Contact;
  room: GroupRoom;
  chatId: string;
}

interface GroupRigOptions {
  /** The grant targets, the group's chat id included by default. */
  grants?: (chatId: string) => Array<{ capability: string; target: string }>;
  /** Who the group lists; this account and Alice and Carol by default. */
  members?: readonly string[];
  /** Leave the master key out of the session file — a group curlew never received a message in. */
  withoutKey?: boolean;
}

/**
 * The 1:1 send world plus its group half: the group service, the multi-recipient endpoint, Carol
 * as a second member, the delivery certificate the chat server hands out, and the group's master
 * key in the session file, which is the only way curlew ever learns one.
 */
async function withGroupRig<T>(options: GroupRigOptions, body: (rig: GroupRig) => Promise<T>): Promise<T> {
  const service = new GroupService();
  const room = service.add('Küche', options.members ?? [OWN_ACI, ALICE_ACI, CAROL_ACI]);
  const chatId = service.chatIdOf(room);
  const grants = options.grants?.(chatId) ?? [grant('signal.send', chatId)];

  let carol!: Contact;
  let mrm!: MultiRecipientServer;
  return withRig(
    { grants },
    async (rig) => {
      // The delivery certificate a group send seals with: this device's own, signed by the same
      // trust root the member devices check it against.
      const key = await ownIdentityKey(rig.dir);
      const pem = toBase64(rig.trust.certificateFor(OWN_ACI, OUR_DEVICE, key).serialize());
      rig.server.delivery = () => pem;
      if (!options.withoutKey) {
        await withSession(rig.dir, async (store) => {
          rememberGroupKey(store, chatId, room.masterKey);
          store.flush();
        });
      }
      return body({ ...rig, service, mrm, carol, room, chatId });
    },
    ({ server, trust }) => {
      carol = server.add(new Contact(CAROL_ACI));
      carol.add(1, 201);
      mrm = new MultiRecipientServer(service, server, trust);
      return {
        membership: service.source(),
        multiRecipientChannel: mrm.channel(),
        serverPublicParams: service.publicParams(),
      };
    },
  );
}

/** A sender over the group, as `openSender` builds one for a grant that names it. */
const openGroup = (rig: GroupRig, addresses: readonly string[] = [rig.chatId]) =>
  rig.backend.openSender(rig.accountId, { account: rig.accountId, addresses: [...addresses] });

/** The chain record the session file holds for this group — its distribution id and who has it. */
async function chainOf(rig: GroupRig): Promise<{ d: string; s: string[]; m: string[] } | null> {
  return withSession(rig.dir, async (store) => {
    const raw = store.get(NS.groupSender, rig.chatId);
    return raw ? (JSON.parse(raw) as { d: string; s: string[]; m: string[] }) : null;
  });
}

/** How many `PUT /v1/messages/<serviceId>` the 1:1 half saw — the sender-key distributions. */
const putsTo = (rig: GroupRig, serviceId: string): number =>
  rig.server.requests.filter((r) => r.verb === 'PUT' && r.path === `/v1/messages/${serviceId}`).length;

export default async () => {
  await describe('signal: group send — the gates', async () => {
    const members = (permitted: readonly string[]) => new GroupMembers(permitted);

    await it('opens the sealed-sender certificate only for a permit that names a group', () => {
      const request: ChatRequestLike = {
        verb: 'GET',
        path: '/v1/certificate/delivery?includeE164=false',
        headers: [],
      };
      expect(sendRefusal(request, [ALICE_ACI])).not.toBe(null);
      expect(sendRefusal(request, [ALICE_ACI], members([ALICE_ACI]))).not.toBe(null);
      expect(sendRefusal(request, [ALICE_ACI], members(['group:abc']))).toBe(null);
    });

    await it('reaches a group member’s pre-keys only after the group service named them', () => {
      const keys: ChatRequestLike = { verb: 'GET', path: `/v2/keys/${CAROL_ACI}/*`, headers: [] };
      const message: ChatRequestLike = {
        verb: 'PUT',
        path: `/v1/messages/${CAROL_ACI}`,
        headers: [],
      };
      const gate = members(['group:abc']);
      expect(sendRefusal(keys, [], gate)).not.toBe(null);
      expect(sendRefusal(message, [], gate)).not.toBe(null);
      gate.admit('group:abc', [CAROL_ACI]);
      expect(sendRefusal(keys, [], gate)).toBe(null);
      expect(sendRefusal(message, [], gate)).toBe(null);
    });

    await it('refuses to widen the gate to a group no grant names', () => {
      const gate = members(['group:abc']);
      let refusal = '';
      try {
        gate.admit('group:other', [CAROL_ACI]);
      } catch (err) {
        refusal = (err as Error).message;
      }
      expect(refusal.includes('no grant names')).toBe(true);
      expect(gate.has(CAROL_ACI)).toBe(false);
    });

    await it('admits nobody for a permit that names no group', () => {
      const gate = members([ALICE_ACI]);
      expect(gate.groups).toBe(false);
      expect(gate.permits('group:abc')).toBe(false);
    });

    await it('lets only the one multi-recipient PUT onto the unauthenticated connection', () => {
      const allowed = '/v1/messages/multi_recipient?ts=17&online=false&urgent=true&story=false';
      expect(multiRecipientRefusal({ verb: 'PUT', path: allowed, headers: [] })).toBe(null);
      for (const request of [
        { verb: 'GET', path: allowed },
        { verb: 'PUT', path: '/v1/messages/multi_recipient' },
        { verb: 'PUT', path: `${allowed}&x=1` },
        { verb: 'PUT', path: `/v1/messages/${ALICE_ACI}` },
        { verb: 'GET', path: '/v1/certificate/delivery' },
        { verb: 'GET', path: `/v2/keys/${ALICE_ACI}/*` },
      ]) {
        expect(multiRecipientRefusal({ ...request, headers: [] })).not.toBe(null);
      }
    });

    await it('throws before a refused request reaches the unauthenticated connection', async () => {
      let reached = 0;
      const gated = multiRecipientFetch(async () => {
        reached++;
        return { status: 200 };
      });
      expect(await refused(gated({ verb: 'GET', path: '/v1/profile/x', headers: [] }))).toBe(true);
      expect(reached).toBe(0);
    });
  });

  await describe('signal: group send — one message, every member', async () => {
    await it('hands out the sender key, then sends one envelope every device can read', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        const sent = await sender.send({ to: rig.chatId, text: 'Wer kocht?' });
        await sender.close();
        expect(sent.target).toBe(rig.chatId);
        expect(sent.id.startsWith(`${OWN_ACI}:`)).toBe(true);

        // One PUT, on the unauthenticated connection, for the whole group.
        expect(rig.mrm.requests.length).toBe(1);
        expect(rig.mrm.requests[0].recipients.slice().sort()).toStrictEqual(
          [ALICE_ACI, CAROL_ACI].slice().sort(),
        );
        expect(rig.mrm.requests[0].token.length > 0).toBe(true);

        // Every member device read the same message, with the group named in the sealed wrapper.
        const groupId = toBase64(groupIdOf(rig.room.masterKey));
        expect(rig.mrm.delivered.map((d) => d.to).sort()).toStrictEqual(['alice.1', 'alice.4', 'carol.1']);
        for (const got of rig.mrm.delivered) {
          expect(got.content.dataMessage?.body).toBe('Wer kocht?');
          expect(got.groupId).toBe(groupId);
          expect(got.sender).toBe(`${OWN_ACI}.${OUR_DEVICE}`);
          // Resendable: a member who missed the sender key may ask for the message again.
          expect(got.contentHint).toBe(Signal.ContentHint.Resendable);
          expect(toBase64(got.content.dataMessage!.groupMasterKey!)).toBe(toBase64(rig.room.masterKey));
          expect(got.content.dataMessage?.groupRevision).toBe(7);
        }

        // The sender key reached each member first, as an ordinary 1:1 message.
        expect(putsTo(rig, ALICE_ACI)).toBe(1);
        expect(putsTo(rig, CAROL_ACI)).toBe(1);
        const distributions = rig.server.delivered.filter((d) => d.content.senderKeyDistribution);
        expect(distributions.map((d) => d.to).sort()).toStrictEqual(['alice.1', 'alice.4', 'carol.1']);
        for (const got of distributions) expect(got.content.dataMessage).toBe(null);

        // And the chain is remembered, for exactly the members it was made for.
        const chain = await chainOf(rig);
        expect(chain?.d.length).toBe(36);
        expect(chain?.s.slice().sort()).toStrictEqual(
          [`${ALICE_ACI}.1`, `${ALICE_ACI}.4`, `${CAROL_ACI}.1`].slice().sort(),
        );
        expect(chain?.m.slice().sort()).toStrictEqual([ALICE_ACI, CAROL_ACI].slice().sort());
      });
    });

    await it('tells this account’s other devices, without naming a destination', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        await sender.send({ to: rig.chatId, text: 'Wer kocht?' });
        await sender.close();

        const own = rig.server.delivered.filter((d) => d.to.startsWith('self.'));
        expect(own.map((d) => d.to).sort()).toStrictEqual(['self.1', 'self.3']);
        for (const got of own) {
          const transcript = got.content.syncMessage?.sent;
          // A destination next to the group context would read as a second, direct chat.
          expect(transcript?.destinationServiceId).toBe(null);
          expect(transcript?.message?.body).toBe('Wer kocht?');
          expect(toBase64(transcript!.message!.groupMasterKey!)).toBe(toBase64(rig.room.masterKey));
        }
        // curlew's own device is never written to.
        expect(rig.server.delivered.some((d) => d.to === `self.${OUR_DEVICE}`)).toBe(false);
      });
    });

    await it('asks for the delivery certificate once and keeps it', async () => {
      await withGroupRig({}, async (rig) => {
        const first = await openGroup(rig);
        await first.send({ to: rig.chatId, text: 'eins' });
        await first.close();
        const asked = rig.server.requests.filter((r) => r.path === '/v1/certificate/delivery').length;
        expect(asked).toBe(1);

        rig.server.reset();
        const second = await openGroup(rig);
        await second.send({ to: rig.chatId, text: 'zwei' });
        await second.close();
        expect(rig.server.requests.some((r) => r.path === '/v1/certificate/delivery')).toBe(false);
        expect(rig.mrm.delivered.length).toBe(6);
      });
    });

    await it('hands the sender key out once, however many messages follow', async () => {
      await withGroupRig({}, async (rig) => {
        const first = await openGroup(rig);
        await first.send({ to: rig.chatId, text: 'eins' });
        await first.close();
        const chain = await chainOf(rig);

        rig.server.reset();
        const second = await openGroup(rig);
        await second.send({ to: rig.chatId, text: 'zwei' });
        await second.close();

        expect((await chainOf(rig))?.d).toBe(chain?.d);
        // No second distribution: every device already holds the chain.
        expect(putsTo(rig, ALICE_ACI)).toBe(0);
        expect(putsTo(rig, CAROL_ACI)).toBe(0);
        expect(rig.server.delivered.some((d) => d.content.senderKeyDistribution)).toBe(false);
        expect(rig.mrm.requests.length).toBe(2);
        expect(rig.mrm.delivered.filter((d) => d.content.dataMessage?.body === 'zwei').length).toBe(3);
      });
    });

    await it('starts a new chain when a member left, and keeps the old one when one joined', async () => {
      await withGroupRig({}, async (rig) => {
        const first = await openGroup(rig);
        await first.send({ to: rig.chatId, text: 'eins' });
        await first.close();
        const started = (await chainOf(rig))!.d;

        // Carol leaves. She still holds the old chain key, so nothing may ride on it again.
        rig.room.members = [OWN_ACI, ALICE_ACI];
        rig.server.reset();
        const second = await openGroup(rig);
        await second.send({ to: rig.chatId, text: 'zwei' });
        await second.close();

        const rotated = (await chainOf(rig))!;
        expect(rotated.d === started).toBe(false);
        expect(rotated.m).toStrictEqual([ALICE_ACI]);
        expect(putsTo(rig, ALICE_ACI)).toBe(1);
        expect(rig.mrm.requests[1].recipients).toStrictEqual([ALICE_ACI]);
        expect(rig.mrm.delivered.filter((d) => d.content.dataMessage?.body === 'zwei').length).toBe(2);

        // Carol comes back: a join changes nothing about the messages already sent.
        rig.room.members = [OWN_ACI, ALICE_ACI, CAROL_ACI];
        rig.server.reset();
        const third = await openGroup(rig);
        await third.send({ to: rig.chatId, text: 'drei' });
        await third.close();
        expect((await chainOf(rig))!.d).toBe(rotated.d);
        // Only Carol is handed the chain again; Alice already has it.
        expect(putsTo(rig, ALICE_ACI)).toBe(0);
        expect(putsTo(rig, CAROL_ACI)).toBe(1);
      });
    });

    await it('sends a file into a group, in the message and in the transcript', async () => {
      await withGroupRig({}, async (rig) => {
        const path = join(rig.dir, 'rezept.png');
        writeFileSync(path, new Uint8Array(800).fill(9));
        const sender = await openGroup(rig);
        const sent = await sender.send({ to: rig.chatId, text: 'Rezept', attachments: [{ path }] });
        await sender.close();

        expect(rig.server.uploads.length).toBe(1);
        expect(sent.echoAttachments?.length).toBe(1);
        const pointer = rig.mrm.delivered[0].content.dataMessage?.attachments?.[0];
        expect(pointer?.fileName).toBe('rezept.png');
        expect(pointer?.cdnKey).toBe('synthetic-cdn-key');
        for (const got of rig.mrm.delivered) {
          expect(got.content.dataMessage?.attachments?.length).toBe(1);
          expect(got.content.dataMessage?.body).toBe('Rezept');
        }
        const own = rig.server.delivered.find((d) => d.to === 'self.1')!;
        const transcript = own.content.syncMessage?.sent?.message;
        expect(transcript?.attachments?.[0].cdnKey).toBe('synthetic-cdn-key');
        expect(toBase64(transcript!.groupMasterKey!)).toBe(toBase64(rig.room.masterKey));
      });
    });

    await it('edits, reacts and deletes in a group, each carrying the group context', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        const sent = await sender.send({ to: rig.chatId, text: 'Wer kocht?' });
        const target = { remoteId: sent.id, fromSelf: true };
        await sender.edit?.({ to: rig.chatId, target, text: 'Wer kocht heute?' });
        await sender.react?.({ to: rig.chatId, target, emoji: '👍' });
        await sender.delete?.({ to: rig.chatId, target });
        await sender.close();

        expect(rig.mrm.requests.length).toBe(4);
        const edit = rig.mrm.delivered.find((d) => d.content.editMessage)!;
        expect(edit.content.editMessage?.dataMessage?.body).toBe('Wer kocht heute?');
        expect(toBase64(edit.content.editMessage!.dataMessage!.groupMasterKey!)).toBe(
          toBase64(rig.room.masterKey),
        );
        const reaction = rig.mrm.delivered.find((d) => d.content.dataMessage?.reaction)!;
        expect(reaction.content.dataMessage?.reaction?.emoji).toBe('👍');
        expect(reaction.content.dataMessage?.groupMasterKey !== null).toBe(true);
        const removal = rig.mrm.delivered.find((d) => d.content.dataMessage?.deleteTarget)!;
        expect(removal.content.dataMessage?.groupMasterKey !== null).toBe(true);
      });
    });

    await it('reaches a group through the agent path, with the grant that names it', async () => {
      await withGroupRig({}, async (rig) => {
        await send(rig, rig.chatId, 'vom Agenten');
        expect(rig.mrm.delivered.length).toBe(3);
        expect(rig.mrm.delivered[0].content.dataMessage?.body).toBe('vom Agenten');
      });
    });
  });

  await describe('signal: group send — when the server disagrees', async () => {
    await it('corrects a device mismatch, hands the new device the chain and sends again', async () => {
      await withGroupRig({}, async (rig) => {
        const first = await openGroup(rig);
        await first.send({ to: rig.chatId, text: 'eins' });
        await first.close();

        // A device of Alice's appeared since curlew last looked.
        rig.alice.add(5, 105);
        rig.server.reset();
        rig.mrm.mismatch = [{ uuid: ALICE_ACI, devices: { missingDevices: [5] } }];

        const second = await openGroup(rig);
        await second.send({ to: rig.chatId, text: 'zwei' });
        await second.close();

        // One PUT for 'eins', then two for 'zwei': the refused one and the corrected one.
        expect(rig.mrm.requests.length).toBe(3);
        // Every device could read it, the ones that already held the chain included. That is the
        // point of re-encrypting after a re-distribution: the second distribution message carries
        // the chain further along, and a message encrypted before it would be unreadable to
        // everyone who was just handed it.
        const read = rig.mrm.delivered.filter((d) => d.content.dataMessage?.body === 'zwei');
        expect(read.map((d) => d.to).sort()).toStrictEqual(['alice.1', 'alice.4', 'alice.5', 'carol.1']);
        // The new device was handed the chain before the message went out again.
        expect((await chainOf(rig))!.s.includes(`${ALICE_ACI}.5`)).toBe(true);
        expect(putsTo(rig, ALICE_ACI)).toBe(1);
      });
    });

    await it('gives up rather than loop when the server keeps disagreeing', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        // Nothing changes on the server, so every corrected list is "wrong" again.
        rig.mrm.alwaysMismatch = [{ uuid: ALICE_ACI, devices: { missingDevices: [9] } }];
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('kept disagreeing')).toBe(true);
        expect(rig.mrm.delivered.length).toBe(0);
      });
    });

    await it('names the problem when a mismatch names no device', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        rig.mrm.emptyMismatch = true;
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('without naming a device')).toBe(true);
      });
    });

    await it('sends around a member whose account is gone, and tells the server so in the token', async () => {
      await withGroupRig({}, async (rig) => {
        rig.mrm.unregistered = [CAROL_ACI];
        const sender = await openGroup(rig);
        await sender.send({ to: rig.chatId, text: 'ohne Carol' });
        await sender.close();

        // The refused PUT, then one without Carol; the server verified the second token against
        // exactly Alice's devices, so the endorsement of Carol was taken out of it.
        expect(rig.mrm.requests.length).toBe(2);
        expect(rig.mrm.requests[1].recipients.includes(CAROL_ACI)).toBe(false);
        const read = rig.mrm.delivered.filter((d) => d.content.dataMessage?.body === 'ohne Carol');
        expect(read.map((d) => d.to).sort()).toStrictEqual(['alice.1', 'alice.4']);
      });
    });

    await it('refuses a 404 that names nobody curlew addressed', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        rig.mrm.bareNotFound = true;
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('404')).toBe(true);
        expect(rig.mrm.delivered.length).toBe(0);
      });
    });

    await it('stops when nobody else in the group has an account', async () => {
      await withGroupRig({}, async (rig) => {
        rig.mrm.unregistered = [ALICE_ACI, CAROL_ACI];
        const sender = await openGroup(rig);
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('account any more')).toBe(true);
        expect(rig.mrm.delivered.length).toBe(0);
      });
    });

    await it('reads a refusal as a lost membership rather than a failure to retry', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        rig.mrm.status = 403;
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('no longer be a member')).toBe(true);
      });
    });

    await it('reports any other refusal with its status, and sends nothing', async () => {
      await withGroupRig({}, async (rig) => {
        const sender = await openGroup(rig);
        rig.mrm.status = 508;
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('508')).toBe(true);
        expect(rig.mrm.delivered.length).toBe(0);
      });
    });
  });

  await describe('signal: group send — what it refuses', async () => {
    await it('refuses a group no grant names, without reaching the group service', async () => {
      await withGroupRig({ grants: () => [grant('signal.send', ALICE_ACI)] }, async (rig) => {
        const sender = await openGroup(rig, [ALICE_ACI]);
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('is not granted')).toBe(true);
        expect(rig.service.storageRequests.length).toBe(0);
        expect(rig.mrm.requests.length).toBe(0);
      });
    });

    await it('refuses a group it has no key for, which is one it never received a message in', async () => {
      await withGroupRig({ withoutKey: true }, async (rig) => {
        const sender = await openGroup(rig);
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('no key for this Signal group')).toBe(true);
        expect(rig.service.storageRequests.length).toBe(0);
      });
    });

    await it('refuses a group this account has left', async () => {
      await withGroupRig({}, async (rig) => {
        rig.room.member = false;
        const sender = await openGroup(rig);
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('has left')).toBe(true);
        expect(rig.mrm.requests.length).toBe(0);
      });
    });

    await it('refuses a group the service issues no send authorisation for', async () => {
      await withGroupRig({}, async (rig) => {
        rig.room.endorse = false;
        const sender = await openGroup(rig);
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('no send authorisation')).toBe(true);
        expect(rig.mrm.requests.length).toBe(0);
      });
    });

    await it('refuses a group that lists nobody but this account', async () => {
      await withGroupRig({ members: [OWN_ACI] }, async (rig) => {
        const sender = await openGroup(rig);
        const reason = await reasonOf(sender.send({ to: rig.chatId, text: 'nie' }));
        await sender.close();
        expect(reason.includes('nobody but you')).toBe(true);
        expect(rig.mrm.requests.length).toBe(0);
      });
    });
  });
};
