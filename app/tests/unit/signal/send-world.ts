/**
 * The synthetic world ONE granted Signal send happens in: a linked account in a temporary
 * directory, the two send endpoints as a sender reaches them (the pre-key bundles and the message
 * PUT), the contacts with their devices, and the rig that holds them together.
 *
 * The server is not a script: every copy curlew PUTs is DECRYPTED by the recipient device it was
 * addressed to, with libsignal, and the test reads the decrypted `Content`. So "the message
 * arrived" means the recipient could actually read it — a wrong device, a wrong session or a
 * ciphertext for somebody else fails here rather than passing a shape check. Only a ciphertext the
 * server ANSWERED 2xx is decrypted, because a ratchet step the server rejected never happened for
 * the recipient either.
 *
 * `send.test.ts` drives the direct path with it, `group-send.test.ts` the group one. All
 * identities, accounts and messages are synthetic; nothing reads the real Signal session.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AccountPrompter } from '@curlew/protocol';
import {
  accountIdFor,
  type ChatRequestLike,
  type ChatResponseLike,
  type Content,
  decodeContent,
  EnvelopeType,
  fromBase64,
  sendFetch,
  sessionPath,
  SignalBackend,
  type SignalBackendOptions,
  SignalProtocolStore,
  toBase64,
  unpadPlaintext,
} from '@curlew/signal';
import { SecretStore } from '@curlew/store';
import * as Signal from '@signalapp/libsignal-client';

import { sendAsAgent } from '../../../src/core/actions/send.ts';
import { Party } from './stores.ts';
import {
  ALICE_ACI,
  CAROL_ACI,
  context,
  FakeServer,
  introduce,
  LIB,
  OUR_DEVICE,
  OWN_ACI,
  ourAddress,
  Phone,
  TrustRoot,
} from './world.ts';

export const ACCOUNT = accountIdFor(OWN_ACI);

/** Short names for the ACIs in the assertions, so a device list reads as `alice.1,self.3`. */
export const NAMES: Record<string, string> = {
  [ALICE_ACI]: 'alice',
  [OWN_ACI]: 'self',
  [CAROL_ACI]: 'carol',
};
export const label = (serviceId: string, deviceId: number): string =>
  `${NAMES[serviceId] ?? serviceId}.${deviceId}`;

/** One bundle as `GET /v2/keys/{serviceId}/*` returns it; a local copy of the wire shape. */
export interface DeviceBundleJson {
  deviceId: number;
  registrationId: number;
  preKey: { keyId: number; publicKey: string };
  signedPreKey: { keyId: number; publicKey: string; signature: string };
  pqPreKey: { keyId: number; publicKey: string; signature: string };
}

/** One encrypted copy for one device, as `PUT /v1/messages/{serviceId}` carries it. */
export interface OutgoingMessageJson {
  type: number;
  destinationDeviceId: number;
  destinationRegistrationId: number;
  content: string;
}

export interface PutBody {
  messages: OutgoingMessageJson[];
  timestamp: number;
  online: boolean;
  urgent: boolean;
}

/** What one device received, after it decrypted the copy addressed to it. */
export interface Delivered {
  to: string;
  registrationId: number;
  type: number;
  content: Content;
}

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'curlew-signal-send-'));
}

export function prompter(): AccountPrompter {
  return { ask: async () => '', notify: () => undefined };
}

/** Link curlew's device through the scripted phone, as `signal.test.ts` does. */
export async function link(dir: string): Promise<Phone> {
  const phone = new Phone();
  await new SignalBackend(context(dir), { lib: LIB, linkNetwork: () => phone.network() }).addAccount(
    prompter(),
  );
  return phone;
}

export const req = (verb: string, path: string): ChatRequestLike => ({ verb, path, headers: [] });

export const json = (status: number, value: unknown): ChatResponseLike => ({
  status,
  body: new TextEncoder().encode(JSON.stringify(value)),
});

/** A device's published keys, in the wire shape, from the keys it generated for its bundle. */
export async function bundleJson(party: Party): Promise<DeviceBundleJson> {
  const bundle = await party.bundle();
  const preKey = bundle.preKeyPublic();
  const preKeyId = bundle.preKeyId();
  if (!preKey || preKeyId === null) throw new Error('a test bundle always carries a one-time pre-key');
  return {
    deviceId: bundle.deviceId(),
    registrationId: bundle.registrationId(),
    preKey: { keyId: preKeyId, publicKey: toBase64(preKey.serialize()) },
    signedPreKey: {
      keyId: bundle.signedPreKeyId(),
      publicKey: toBase64(bundle.signedPreKeyPublic().serialize()),
      signature: toBase64(bundle.signedPreKeySignature()),
    },
    pqPreKey: {
      keyId: bundle.kyberPreKeyId(),
      publicKey: toBase64(bundle.kyberPreKeyPublic().serialize()),
      signature: toBase64(bundle.kyberPreKeySignature()),
    },
  };
}

/** Decrypt one copy as the device it was addressed to, and read the `Content` out of it. */
export async function decryptFor(party: Party, message: OutgoingMessageJson): Promise<Content> {
  const bytes = fromBase64(message.content);
  const padded =
    message.type === EnvelopeType.PREKEY_MESSAGE
      ? await Signal.signalDecryptPreKey(
          Signal.PreKeySignalMessage.deserialize(bytes),
          ourAddress(),
          party.address,
          party.sessions,
          party.identity,
          party.preKeys,
          party.signedPreKeys,
          party.kyberPreKeys,
        )
      : await Signal.signalDecrypt(
          Signal.SignalMessage.deserialize(bytes),
          ourAddress(),
          party.address,
          party.sessions,
          party.identity,
        );
  return decodeContent(unpadPlaintext(padded));
}

/**
 * One ACI with its devices. Every device of one account shares ONE identity key — that is what a
 * safety number is — so a reinstall is a second `Contact` with a fresh key, and a replaced session
 * is a `rotate`: new pre-keys and an empty session store under the SAME key.
 */
export class Contact {
  readonly aci: string;
  readonly identity: Signal.PrivateKey;
  readonly devices = new Map<number, Party>();

  constructor(aci: string, identity: Signal.PrivateKey = Signal.PrivateKey.generate()) {
    this.aci = aci;
    this.identity = identity;
  }

  add(deviceId: number, registrationId = 100 + deviceId): Party {
    return this.put(new Party(this.aci, deviceId, registrationId, this.identity));
  }

  put(party: Party): Party {
    this.devices.set(party.address.deviceId(), party);
    return party;
  }

  rotate(deviceId: number): Party {
    const old = this.devices.get(deviceId);
    if (!old) throw new Error(`no device ${deviceId} to rotate`);
    return this.put(new Party(this.aci, deviceId, old.identity.registrationId, this.identity));
  }

  /** The devices in the order the server lists them. */
  ordered(): Party[] {
    return [...this.devices.keys()].sort((a, b) => a - b).map((id) => this.devices.get(id)!);
  }
}

/**
 * Signal's two send endpoints, as a sender reaches them: the pre-key bundles and the message PUT.
 *
 * A PUT is answered 409 when the addressed devices do not match the ones this server lists — which
 * is derived, never scripted, so a fan-out bug cannot be hidden by a lenient fake. `stale` scripts
 * the one case a client cannot see coming (410: the recipient replaced a session), `putStatus` a
 * raw failure, `alwaysMismatch` a server that never agrees.
 */
export class SendServer {
  readonly contacts = new Map<string, Contact>();
  readonly requests: Array<{ verb: string; path: string; body: unknown }> = [];
  readonly delivered: Delivered[] = [];
  /** The permitted service ids each `openSender` built its gate from. */
  readonly opened: string[][] = [];
  /** What the CDN received: the form it was addressed with and the ciphertext. */
  readonly uploads: Array<{ cdn: number; key: string; data: Uint8Array }> = [];
  /** Devices that answer the next PUT with 410 and get fresh keys, once. */
  readonly stale = new Map<string, number[]>();
  /** A raw failure status for the next PUT to this service id, once. */
  readonly putStatus = new Map<string, number>();
  alwaysMismatch = false;
  /**
   * This device's delivery certificate, base64 — set only by a group test. A 1:1 sender never
   * asks for one and could not: its gate refuses the path (`guard.ts`, ADR 0024).
   */
  delivery: (() => string) | null = null;
  /** One bundle per device: a device's published keys do not change because they were read twice. */
  private readonly bundles = new WeakMap<Party, DeviceBundleJson>();

  add(contact: Contact): Contact {
    this.contacts.set(contact.aci, contact);
    return contact;
  }

  /** Forget what was recorded, keeping the sessions — for a second send with a clean ledger. */
  reset(): void {
    this.requests.length = 0;
    this.delivered.length = 0;
  }

  /**
   * The `sendChannel` a backend is built with: the gate from `guard.ts`, then this server. The
   * group half of the gate is passed through exactly as the real `sendChannelFor` does — a group
   * send reaches a member's pre-keys through it and through nothing else.
   */
  channel(): NonNullable<SignalBackendOptions['sendChannel']> {
    return async (_account, recipients, members) => {
      this.opened.push([...recipients]);
      return {
        fetch: sendFetch((request) => this.answer(request), recipients, members),
        close: async () => undefined,
      };
    };
  }

  private async answer(request: ChatRequestLike): Promise<ChatResponseLike> {
    const path = request.path.split('?')[0];
    const body = request.body ? (JSON.parse(new TextDecoder().decode(request.body)) as unknown) : null;
    this.requests.push({ verb: request.verb, path, body });
    const keys = /^\/v2\/keys\/([^/]+)\/\*$/.exec(path);
    if (request.verb === 'GET' && keys) return this.keysOf(keys[1]);
    if (request.verb === 'GET' && path === '/v1/certificate/delivery') {
      return this.delivery ? json(200, { certificate: this.delivery() }) : { status: 404 };
    }
    if (request.verb === 'GET' && path === '/v4/attachments/form/upload') {
      return json(200, {
        cdn: 3,
        key: 'synthetic-cdn-key',
        headers: { 'x-synthetic': '1' },
        signedUploadLocation: 'https://cdn3.example.invalid/attachments/upload',
      });
    }
    const send = /^\/v1\/messages\/([^/]+)$/.exec(path);
    if (request.verb === 'PUT' && send) return this.put(send[1], body as PutBody);
    return { status: 404 };
  }

  private async keysOf(serviceId: string): Promise<ChatResponseLike> {
    const contact = this.contacts.get(serviceId);
    if (!contact) return { status: 404 };
    const devices: DeviceBundleJson[] = [];
    for (const party of contact.ordered()) {
      const cached = this.bundles.get(party);
      const bundle = cached ?? (await bundleJson(party));
      if (!cached) this.bundles.set(party, bundle);
      devices.push(bundle);
    }
    return json(200, { identityKey: toBase64(contact.identity.getPublicKey().serialize()), devices });
  }

  private async put(serviceId: string, body: PutBody): Promise<ChatResponseLike> {
    const forced = this.putStatus.get(serviceId);
    if (forced !== undefined) {
      this.putStatus.delete(serviceId);
      return { status: forced };
    }
    if (this.alwaysMismatch) return json(409, { missingDevices: [7] });
    const contact = this.contacts.get(serviceId);
    if (!contact) return { status: 404 };

    const stale = this.stale.get(serviceId);
    if (stale !== undefined) {
      this.stale.delete(serviceId);
      for (const deviceId of stale) if (contact.devices.has(deviceId)) contact.rotate(deviceId);
      return json(410, { staleDevices: stale });
    }

    // A sender never writes to the device it is: the own fan-out has to leave curlew out.
    const expected = contact
      .ordered()
      .map((party) => party.address.deviceId())
      .filter((deviceId) => !(serviceId === OWN_ACI && deviceId === OUR_DEVICE));
    const addressed = body.messages.map((message) => message.destinationDeviceId);
    const missingDevices = expected.filter((deviceId) => !addressed.includes(deviceId));
    const extraDevices = addressed.filter((deviceId) => !expected.includes(deviceId));
    if (missingDevices.length > 0 || extraDevices.length > 0) {
      return json(409, {
        ...(missingDevices.length > 0 ? { missingDevices } : {}),
        ...(extraDevices.length > 0 ? { extraDevices } : {}),
      });
    }

    for (const message of body.messages) {
      const party = contact.devices.get(message.destinationDeviceId)!;
      const content = await decryptFor(party, message);
      // A device that is handed a sender key really processes it, exactly as `decrypt.ts` does on
      // the receive side. Without this a group message would be undecryptable here for a reason
      // the recipient would not have — and the group test could not tell a missing distribution
      // from a wrong one.
      if (content.senderKeyDistribution) {
        await Signal.processSenderKeyDistributionMessage(
          ourAddress(),
          Signal.SenderKeyDistributionMessage.deserialize(
            content.senderKeyDistribution as Uint8Array<ArrayBuffer>,
          ),
          party.senderKeys,
        );
      }
      this.delivered.push({
        to: label(serviceId, message.destinationDeviceId),
        registrationId: message.destinationRegistrationId,
        type: message.type,
        content,
      });
    }
    return json(200, {});
  }
}

export interface Rig {
  dir: string;
  configPath: string;
  dbPath: string;
  accountId: string;
  backend: SignalBackend;
  phone: Phone;
  server: SendServer;
  /** The receive side, for the echo-replacement case. */
  inbox: FakeServer;
  alice: Contact;
  own: Contact;
  /**
   * The sealed-sender trust root the backend was built with. A group send needs a certificate
   * signed by it — the one `GET /v1/certificate/delivery` hands out (`server.delivery`).
   */
  trust: TrustRoot;
}

export const grant = (capability: string, address: string) => ({
  capability,
  target: `${ACCOUNT}/${address}`,
});

export const GRANTED = { grants: [grant('signal.send', ALICE_ACI)] };
export const GRANTED_SELF = { grants: [grant('signal.send', OWN_ACI)] };

/** What a caller may add to the backend, built from the parts the rig has at that point. */
export interface RigParts {
  dir: string;
  server: SendServer;
  trust: TrustRoot;
}

/**
 * A linked account in a temporary directory, a config, the send server and a backend over both.
 *
 * Alice has two devices (1 and 4) and the account has three: the phone, curlew itself — listed,
 * because the server lists every device, and never written to — and one more linked device.
 *
 * `extras` is the group half: the member list source and the unauthenticated connection a group
 * send needs (`group-send.test.ts`). It runs after the account is linked, so it can read the
 * device's own identity key, and before the backend exists, which is what a backend option is for.
 */
export async function withRig<T>(
  config: unknown,
  body: (rig: Rig) => Promise<T>,
  extras?: (parts: RigParts) => Partial<SignalBackendOptions>,
): Promise<T> {
  const dir = tempDir();
  try {
    const phone = await link(dir);
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(config));

    const server = new SendServer();
    const alice = server.add(new Contact(ALICE_ACI));
    alice.add(1, 101);
    alice.add(4, 104);
    const own = server.add(new Contact(OWN_ACI, phone.identity));
    own.put(phone.device);
    own.add(OUR_DEVICE);
    own.add(3, 103);

    const inbox = new FakeServer();
    const trust = new TrustRoot();
    const backend = new SignalBackend(context(dir), {
      lib: LIB,
      trustRoots: trust.publicKeys,
      connector: () => inbox.connector(),
      requestContacts: false,
      sendChannel: server.channel(),
      upload: async (form, data) => {
        server.uploads.push({ cdn: form.cdn, key: form.key, data });
      },
      download: async () => {
        throw new Error('no CDN in tests');
      },
      receiver: { maxMs: 5_000 },
      ...extras?.({ dir, server, trust }),
    });
    return await body({
      dir,
      configPath,
      dbPath: join(dir, 'index.db'),
      accountId: ACCOUNT,
      backend,
      phone,
      server,
      inbox,
      alice,
      own,
      trust,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Start a session from `party` to curlew's device, off the session file, so it can encrypt an
 * envelope to us. Where a send comes first, curlew's own fan-out does this: the pre-key message it
 * PUTs starts the session when the party decrypts it. Where nothing was sent yet, this does.
 */
export async function introduceTo(rig: Rig, party: Party): Promise<void> {
  await withSession(rig.dir, async (store) => introduce(party, store));
}

/**
 * Open the account's own session file, as a test that asserts on what a send wrote needs it.
 *
 * Only between sends: the backend holds this file for the length of one, and a second handle on it
 * would be a second view of the same ratchet — which is what the store fence exists to prevent.
 */
export async function withSession<T>(
  dir: string,
  body: (store: SignalProtocolStore) => Promise<T>,
  accountId: string = ACCOUNT,
): Promise<T> {
  const file = SecretStore.open(sessionPath(context(dir).secretsDir, accountId));
  try {
    return await body(SignalProtocolStore.open(LIB, file));
  } finally {
    file.close();
  }
}

/** This device's own identity public key, read off the session file the link wrote. */
export async function ownIdentityKey(dir: string): Promise<Signal.PublicKey> {
  return withSession(dir, async (store) => store.identityKey().getPublicKey());
}

export const send = (rig: Rig, to: string, text: string) =>
  sendAsAgent({
    accountId: rig.accountId,
    to,
    text,
    frontend: 'cli',
    dbPath: rig.dbPath,
    configPath: rig.configPath,
    writeLogPath: join(rig.dir, 'writes.log'),
    backend: rig.backend,
  });

export async function refused(promise: Promise<unknown>): Promise<boolean> {
  try {
    await promise;
    return false;
  } catch {
    return true;
  }
}

export async function reasonOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '';
  } catch (err) {
    return (err as Error).message;
  }
}

export function threw(fn: () => void): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}
