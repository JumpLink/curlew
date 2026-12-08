/**
 * The Signal backend — a `delivery` driver behind the same port as every other backend, loaded
 * only through the registry, and only after its terms notice was accepted.
 *
 * libsignal is loaded on first use (`lib.ts`): constructing the backend, listing its accounts and
 * reading its manifest touch no native code, so curlew starts on a platform without the addon.
 */

import { _, errText, fmt, visibleAccounts } from '@curlew/protocol';
import type {
  AttachmentFetcher,
  AccountPrompter,
  BackendAccount,
  ListAccountsOptions,
  BackendContext,
  DeliveryBackend,
  DeliveryConnectOptions,
  DeliverySession,
  MessageSender,
  SendBackend,
  SendPermit,
  SetAsideLedger,
} from '@curlew/protocol';
import { removeSecretFiles, SecretStore } from '@curlew/store';
import { existsSync } from 'node:fs';
import { isOwnAci, listSessionAccounts, sessionPath } from './accounts.ts';
import { SIGNAL_TRUST_ROOTS_BASE64 } from './constants.ts';
import { SignalAttachments } from './attachments.ts';
import { type AttachmentDownloader, httpsDownloader, shouldRequestContacts } from './contacts.ts';
import type { AttachmentUploader } from './upload.ts';
import { EnvelopeDecryptor } from './decrypt.ts';
import { type ChatFetch, GroupMembers } from './guard.ts';
import { FileJournal, journalPath } from './journal.ts';
import { type SignalLib, loadSignalLib } from './lib.ts';
import { type LinkNetwork, linkSignal } from './link.ts';
import { SIGNAL_MANIFEST } from './manifest.ts';
import {
  GroupNames,
  type GroupMembershipSource,
  type GroupNameSource,
  GroupTitles,
  rememberGroupKey,
} from './groups.ts';
import { SignalMapper } from './map.ts';
import {
  authenticatedChannel,
  createNet,
  groupsChannel,
  isDelinked,
  linkChannel,
  liveConnector,
  multiRecipientChannel,
  sendChannel,
} from './net.ts';
import { fromBase64, type DeviceAccount, readSetAside, SignalProtocolStore } from './protocol-store.ts';
import { openProvisioning } from './provisioning.ts';
import { type ChatConnector, type ReceiverOptions, relinkHint, SignalReceiver } from './receiver.ts';
import { normalizeServiceId } from './schema.ts';
import { type SignalGroupSendSession, SignalSender } from './send.ts';

/** The non-secret settings this backend reads from `backends.signal.settings`. */
export interface SignalSettings {
  /** The name the phone lists this device under. */
  deviceName: string;
  /** Whether group names are fetched from Signal's group service (default on). */
  groupNames: boolean;
}

export function parseSettings(settings: BackendContext['settings']): SignalSettings {
  const unknown = Object.keys(settings).filter((k) => k !== 'deviceName' && k !== 'groupNames');
  if (unknown.length > 0) {
    throw new Error(
      `unknown setting(s) for signal: ${unknown.join(', ')} — the only ones are deviceName and groupNames; the keys live in the 0600 session file, never in the config`,
    );
  }
  if (settings.groupNames !== undefined && typeof settings.groupNames !== 'boolean') {
    throw new Error('backends.signal.settings.groupNames must be true or false');
  }
  const name = settings.deviceName;
  if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 50)) {
    throw new Error('backends.signal.settings.deviceName must be a name of 1–50 characters');
  }
  return {
    deviceName: typeof name === 'string' ? name.trim() : 'curlew',
    groupNames: settings.groupNames !== false,
  };
}

export interface SignalBackendOptions {
  /** libsignal, for a test that has it loaded already. */
  lib?: SignalLib;
  /** The receive connection — a test hands in a scripted one. */
  connector?: (account: DeviceAccount) => ChatConnector;
  /** The link's network — a test plays the phone. */
  linkNetwork?: (lib: SignalLib) => LinkNetwork;
  /**
   * The connection ONE granted send uses — a test plays the server. Whatever provides it puts the
   * `sendFetch` gate on it, the same way the link's `channel()` carries `guardedFetch('link', …)`.
   */
  sendChannel?: (
    account: DeviceAccount,
    recipients: readonly string[],
    members?: GroupMembers,
  ) => Promise<{ fetch: ChatFetch; close(): Promise<void> }>;
  /**
   * Where a group's name comes from — a test plays the group service. By default the real one:
   * the day's credentials on a chat connection behind the groups gate, then the storage host.
   */
  groupNames?: (account: DeviceAccount, lib: SignalLib) => GroupNameSource;
  /**
   * Who is in a group and the proof this account may write to them (ADR 0024) — a test plays the
   * group service. The same read as `groupNames` by default, asked for its member list.
   */
  membership?: (account: DeviceAccount, lib: SignalLib) => GroupMembershipSource;
  /**
   * The unauthenticated connection ONE group envelope leaves on — a test plays the server.
   * Whatever provides it puts the `multiRecipientFetch` gate on it.
   */
  multiRecipientChannel?: () => Promise<{ fetch: ChatFetch; close(): Promise<void> }>;
  /**
   * The zkgroup server parameters every group credential, presentation and send endorsement is
   * verified against — Signal's production ones by default, its own for a test that plays the
   * group service. One option, because the two halves have to agree: a group read authenticated
   * by one server's parameters and endorsements verified against another's never line up.
   */
  serverPublicParams?: Uint8Array;
  /** The contact-sync download, and the one a tapped attachment uses. */
  download?: AttachmentDownloader;
  /** Where a sent file's ciphertext goes — a test plays the CDN. The real HTTPS upload by default. */
  upload?: AttachmentUploader;
  /** Sealed-sender trust roots (serialized public keys); Signal's production roots by default. */
  trustRoots?: readonly Uint8Array[];
  receiver?: Omit<ReceiverOptions, 'mode' | 'journal' | 'download'>;
  /** Ask the phone for the contact list when none ever arrived. On by default; a test turns it off. */
  requestContacts?: boolean;
}

export class SignalBackend implements DeliveryBackend, SendBackend {
  readonly manifest = SIGNAL_MANIFEST;
  readonly kind = 'delivery' as const;
  private readonly context: BackendContext;
  private readonly options: SignalBackendOptions;

  constructor(context: BackendContext, options: SignalBackendOptions = {}) {
    this.context = context;
    this.options = options;
  }

  private lib(): Promise<SignalLib> {
    return this.options.lib ? Promise.resolve(this.options.lib) : loadSignalLib();
  }

  async listAccounts(options?: ListAccountsOptions): Promise<BackendAccount[]> {
    return visibleAccounts(this.context, listSessionAccounts(this.context.secretsDir), options);
  }

  /** Unlink: the stored session goes, the indexed messages stay. */
  async removeAccount(accountId: string): Promise<void> {
    const path = sessionPath(this.context.secretsDir, accountId);
    removeSecretFiles(path, [journalPath(path)]);
  }

  /**
   * The download handle for received files. It needs no session state — the key is in the stored
   * message — so it cannot collide with the receive loop's lease. A missing account is still refused.
   */
  async openAttachments(accountId: string): Promise<AttachmentFetcher> {
    if (!existsSync(sessionPath(this.context.secretsDir, accountId))) {
      throw new Error(
        fmt(_('no Signal session for {account} — {hint}'), { account: accountId, hint: relinkHint() }),
      );
    }
    return new SignalAttachments((limit) => this.options.download ?? httpsDownloader(limit));
  }

  /** The own ACI is the one self-address Signal knows; see `isOwnAci` for what is not recognised. */
  async isSelfAddress(accountId: string, to: string): Promise<boolean> {
    return isOwnAci(accountId, to);
  }

  /**
   * The plaintexts this build could not map, read back from the account file: sender, time, why
   * and size, never the message. That is what finds them on the phone and what a decoder bug
   * report needs.
   *
   * A missing or empty session file is an empty ledger, not a failure — the file is opened, never
   * created, so asking about an account that was never linked changes nothing on disk. And no
   * libsignal: this must answer where the native addon does not load.
   */
  async setAsideLedger(accountId: string): Promise<SetAsideLedger> {
    const path = sessionPath(this.context.secretsDir, accountId);
    if (!existsSync(path)) return { entries: [], dropped: 0 };
    const file = SecretStore.open(path);
    try {
      return readSetAside(file);
    } finally {
      file.close();
    }
  }

  /** Link curlew as a device: a QR code to scan with the phone. */
  async addAccount(prompter: AccountPrompter): Promise<BackendAccount> {
    const settings = parseSettings(this.context.settings);
    const lib = await this.lib();
    const network =
      this.options.linkNetwork?.(lib) ??
      (() => {
        const net = createNet(lib);
        return {
          provisioning: (key, listener) => openProvisioning(lib, net, key, listener),
          channel: () => linkChannel(net),
          authenticatedChannel: (username: string, password: string) =>
            authenticatedChannel(net, username, password),
        } satisfies LinkNetwork;
      })();
    return linkSignal(lib, this.context, prompter, network, { deviceName: settings.deviceName });
  }

  /**
   * Open the account's session file and its linked device — what both a sync and a send start
   * from. The caller owns `file` and must close it.
   */
  private async openSession(
    accountId: string,
    lib: SignalLib,
  ): Promise<{ path: string; file: SecretStore; store: SignalProtocolStore; account: DeviceAccount }> {
    const path = sessionPath(this.context.secretsDir, accountId);
    if (!existsSync(path))
      throw new Error(
        fmt(_('no Signal session for {account} — {hint}'), { account: accountId, hint: relinkHint() }),
      );
    const file = SecretStore.open(path);
    const store = SignalProtocolStore.open(lib, file);
    const account = store.account();
    if (!account) {
      file.close();
      throw new Error(
        fmt(_('the Signal session {account} was never linked — {hint}'), {
          account: accountId,
          hint: relinkHint(),
        }),
      );
    }
    return { path, file, store, account };
  }

  /**
   * The chat connection ONE granted send uses, with its own gate: the permitted service ids are
   * the permit's addresses plus this account's own ACI, where the `SyncMessage.Sent` transcript
   * goes. Both send paths — the direct one and the in-session one — open theirs here, so neither
   * can reach an address the other could not.
   */
  private async sendChannelFor(
    lib: SignalLib,
    account: DeviceAccount,
    permit: SendPermit,
  ): Promise<{ fetch: ChatFetch; close(): Promise<void>; members: GroupMembers }> {
    const recipients: string[] = [
      ...permit.addresses.map((address) => normalizeServiceId(address) ?? address),
      account.aci,
    ];
    // The group half of the gate is built from the SAME permit and handed to both the connection
    // and the sender, so what the group service admits during the send widens exactly one gate.
    const members = new GroupMembers(permit.addresses);
    const channel = await (this.options.sendChannel ?? ((a, r, m) => sendChannel(createNet(lib), a, r, m)))(
      account,
      recipients,
      members,
    );
    return { ...channel, members };
  }

  /**
   * What a GROUP send needs beyond the send channel (ADR 0024): who is in the group, the gate the
   * group service's answer widens, and the unauthenticated connection the one envelope leaves on.
   *
   * Null when the permit names no group — a 1:1 sender is then built exactly as before, and
   * `group:<id>` is refused by `SignalSender` for want of this.
   */
  private groupSendFor(
    lib: SignalLib,
    account: DeviceAccount,
    members: GroupMembers,
  ): SignalGroupSendSession | null {
    if (!members.groups) return null;
    const membership: GroupMembershipSource =
      this.options.membership?.(account, lib) ?? this.groupSource(lib, account).membershipOf;
    const openMultiRecipient =
      this.options.multiRecipientChannel ?? (() => multiRecipientChannel(createNet(lib)));
    return {
      membership,
      members,
      openMultiRecipient,
      ...(this.options.serverPublicParams ? { serverPublicParams: this.options.serverPublicParams } : {}),
    };
  }

  /** The real group service on its own chat connection, behind the groups gate. */
  private groupSource(lib: SignalLib, account: DeviceAccount): GroupNames {
    const net = createNet(lib);
    return new GroupNames({
      lib,
      account,
      openChannel: () => groupsChannel(net, account),
      ...(this.options.serverPublicParams ? { serverPublicParams: this.options.serverPublicParams } : {}),
    });
  }

  /**
   * A handle that may send ONE account's messages to the addresses the permit names (ADR 0004).
   *
   * It gets its own chat connection and its own gate (`sendChannelFor`), and its own open session
   * file: this path is for a process that has the ratchet state to ITSELF, which it holds through
   * the receive lease the manifest asks for with `sendSharesReceiveState`. Where another process
   * holds that lease, the send goes to it instead and arrives at `DeliverySession.openSender`
   * below — same permit, same gate, one ratchet.
   */
  async openSender(accountId: string, permit: SendPermit): Promise<MessageSender> {
    parseSettings(this.context.settings);
    const lib = await this.lib();
    const { file, store, account } = await this.openSession(accountId, lib);
    let channel: { fetch: ChatFetch; close(): Promise<void>; members: GroupMembers };
    try {
      channel = await this.sendChannelFor(lib, account, permit);
    } catch (err) {
      file.close();
      throw err;
    }
    const groups = this.groupSendFor(lib, account, channel.members);
    return new SignalSender(
      {
        lib,
        store,
        account,
        fetch: channel.fetch,
        ...(groups ? { groups } : {}),
        ...(this.options.upload ? { upload: this.options.upload } : {}),
        onClose: async () => {
          try {
            await channel.close();
          } finally {
            // Only a send the server accepted flushed its ratchet state (see `deliver`); whatever
            // is still dirty belongs to a message that did not go out, and keeping it would leave
            // the session ahead of where the recipient believes it is.
            store.discard();
            file.close();
          }
        },
      },
      permit,
    );
  }

  async connect(accountId: string, options: DeliveryConnectOptions): Promise<DeliverySession> {
    const settings = parseSettings(this.context.settings);
    const lib = await this.lib();
    const { path, file, store, account } = await this.openSession(accountId, lib);
    let journal: FileJournal;
    try {
      journal = FileJournal.open(journalPath(path));
    } catch (err) {
      file.close();
      throw err;
    }
    const decryptor = new EnvelopeDecryptor(lib, store, {
      trustRoots: this.options.trustRoots ?? SIGNAL_TRUST_ROOTS_BASE64.map(fromBase64),
    });
    // Declared before the mapper, assigned after the receiver: the mapper reports the groups it
    // sees, and naming them writes through the receiver's fence.
    let titles: GroupTitles | null = null;
    const mapper = new SignalMapper(
      account.aci,
      (masterKey) =>
        lib.zk.GroupSecretParams.deriveFromMasterKey(
          new lib.zk.GroupMasterKey(masterKey as Uint8Array<ArrayBuffer>),
        )
          .getPublicParams()
          .getGroupIdentifier()
          .serialize(),
      // Null on a session linked before the number was kept; the mapper then cannot recognise
      // our own number in a sent transcript, which is why it is stored at link time.
      store.pni(),
      (chatId, masterKey, revision) => {
        // Remembered whatever `groupNames` says: the key is what a SEND needs (ADR 0024), and it
        // is written inside the receiver's own processing, so the next commit carries it.
        rememberGroupKey(store, chatId, masterKey);
        titles?.seen(chatId, masterKey, revision);
      },
    );
    const connector = this.options.connector?.(account) ?? liveConnector(createNet(lib), account);
    const receiver = new SignalReceiver(connector, decryptor, mapper, store, {
      isDelinked: (err) => isDelinked(lib, err),
      ...this.options.receiver,
      mode: options.mode,
      journal,
      download: this.options.download ?? httpsDownloader(),
    });
    if (settings.groupNames) {
      const source: GroupNameSource =
        this.options.groupNames?.(account, lib) ?? this.groupSource(lib, account).nameOf;
      titles = new GroupTitles(store, source, (work) => receiver.exclusive(work));
    }
    await receiver.start();
    // A linked device gets the contact list only by asking the phone for it. Never blocks or
    // fails the receive: it runs behind the store fence and a failure is only logged.
    if ((this.options.requestContacts ?? true) && shouldRequestContacts(store.contactsState(), Date.now())) {
      void receiver
        .exclusive(async () => {
          const channel = await this.sendChannelFor(lib, account, { account: accountId, addresses: [] });
          try {
            const sender = new SignalSender(
              { lib, store, account, fetch: channel.fetch, onClose: async () => undefined },
              { account: accountId, addresses: [] },
            );
            await sender.requestContactsNow();
            store.markContactsRequested(Date.now());
            store.flush();
          } finally {
            await channel.close().catch(() => undefined);
            if (store.pending > 0) store.reload();
          }
        })
        .catch((err: unknown) => {
          console.warn(`signal: asking the phone for the contact list failed (${errText(err)})`);
        });
    }
    return {
      nextBatch: async () => {
        const batch = await receiver.nextBatch();
        // The batch is journaled before it gets here, so a slow group service delays its
        // hand-over and cannot lose a message; every lookup is bounded (`GroupTitles`).
        if (batch && titles) batch.push(...(await titles.resolve()));
        return batch;
      },
      outcome: () => {
        const outcome = receiver.outcome();
        if (!titles?.problem) return outcome;
        return { ...outcome, error: [outcome.error, titles.problem].filter(Boolean).join('; ') };
      },
      /**
       * Send on THIS session's ratchet state, for the process that holds the receive lease — what
       * `curlew daemon` serves over the session bus (ADR 0004, amendment 2026-10-30).
       *
       * Three things make it the same send as the direct path and not a hole in it: the permit is
       * re-checked by `SignalSender` exactly as there, the connection carries the same per-permit
       * gate (`sendChannelFor`), and the whole send runs inside `receiver.exclusive`, so it never
       * interleaves with a decrypt on the shared store.
       *
       * What the send did not get on the wire leaves memory again before the fence opens.
       * `store.discard()` would not do here — it clears the dirty set but keeps the changed values
       * in memory, and the receiver goes on using them — so the store is rewound from the file,
       * which is safe precisely because a drain always ends in a commit: inside the fence, disk
       * and memory agreed before the send started.
       *
       * `close()` closes the channel the send opened and nothing else: this session's connection,
       * journal and file belong to the receiver and outlive every sender.
       */
      openSender: async (permit: SendPermit): Promise<MessageSender> => {
        const channel = await this.sendChannelFor(lib, account, permit);
        const groups = this.groupSendFor(lib, account, channel.members);
        return new SignalSender(
          {
            lib,
            store,
            account,
            fetch: channel.fetch,
            ...(groups ? { groups } : {}),
            ...(this.options.upload ? { upload: this.options.upload } : {}),
            onClose: () => channel.close(),
            exclusive: (send) =>
              receiver.exclusive(async () => {
                try {
                  return await send();
                } finally {
                  if (store.pending > 0) store.reload();
                }
              }),
          },
          permit,
        );
      },
      close: async () => {
        try {
          await receiver.close();
        } finally {
          // Every commit flushed what it acknowledged. What is still dirty belongs to envelopes
          // that were NOT acknowledged: saving it would make their redelivery a "duplicate" and
          // lose them. So it is dropped, and the server delivers those envelopes again.
          store.discard();
          file.close();
        }
      },
    };
  }
}
