/**
 * The Matrix backend — a `chat` driver behind the same port as every other backend, loaded
 * only through the registry.
 */

import { _, chooseOption, fmt, visibleAccounts } from '@curlew/protocol';
import type {
  AccountPrompter,
  AttachmentFetcher,
  AvatarSource,
  BackendAccount,
  ListAccountsOptions,
  BackendContext,
  ChatBackend,
  ChatSession,
  MessageSender,
  SendBackend,
  SendPermit,
} from '@curlew/protocol';
import { removeSecretFiles, SecretStore } from '@curlew/store';
import { existsSync } from 'node:fs';
import type { MatrixApi, MatrixEncrypt, MatrixLoginPrompts } from './api.ts';
import {
  type AccountRecord,
  accountPath,
  isOwnUserId,
  listAccounts,
  readAccessToken,
  readAccountRecord,
  secretStoreLedger,
} from './accounts.ts';
import { connectMatrixClient, isLoggedOutError, isTemporaryError, type MatrixConnector } from './client.ts';
import { MatrixAttachments } from './attachments.ts';
import { MatrixAvatars } from './avatars.ts';
import { readOnlyFetch, sendFetch } from './guard.ts';
import { loginMatrix } from './login.ts';
import { reportUndecryptable } from './redact.ts';
import { isRoomId, roomHoldsOnly } from './self-room.ts';
import { MATRIX_MANIFEST } from './manifest.ts';
import { matrixSendApi, MatrixSender } from './send.ts';
import { MatrixChatSession } from './session.ts';

/** A Matrix account whose token the server no longer knows: the daemon stops it instead of retrying. */
export class MatrixLoggedOutError extends Error {
  readonly loggedOut = true;
  constructor(message: string) {
    super(message);
    this.name = 'MatrixLoggedOutError';
  }
}

/** One open Matrix connection the daemon keeps (ADR 0007 §5): a sync loop plus fresh history walks. */
export interface MatrixLiveConnection {
  /** A new session over the open client; closing it leaves the client running. */
  chatSession(): ChatSession;
  onArrival(listener: () => void): () => void;
  onClosed(listener: (reason: string, loggedOut: boolean) => void): void;
  /**
   * A sender that can encrypt, because this connection holds the crypto store (ADR 0019 §1): the
   * daemon exports it over the session bus, so a send from the window or the CLI reaches the one
   * process that can turn a message into an `m.room.encrypted`.
   *
   * Closing the sender closes its send window and its own secret-file handle, never this
   * connection.
   */
  openSender(permit: SendPermit): Promise<MessageSender>;
  close(): Promise<void>;
}

export const reloginHint = (): string => _('add the account again in Accounts');

/** The login questions, asked through whatever frontend is running. */
export function matrixPrompts(prompter: AccountPrompter): MatrixLoginPrompts {
  return {
    method: () =>
      chooseOption<'password' | 'token'>(prompter, _('How do you want to log in to Matrix?'), [
        { id: 'password', title: _('Password'), subtitle: _('Your Matrix user and password') },
        {
          id: 'token',
          title: _('Access Token'),
          subtitle: _('For servers without password login, such as matrix.org'),
        },
      ]),
    token: () => prompter.ask(_('Access token'), { secret: true }),
    homeserver: () => prompter.ask(_('Homeserver (URL like https://matrix.example.org, or the server name)')),
    user: () => prompter.ask(_('Matrix user (@name:example.org)')),
    password: () => prompter.ask(_('Password'), { secret: true }),
    notify: (message) => prompter.notify(message),
  };
}

export class MatrixBackend implements ChatBackend, SendBackend {
  readonly manifest = MATRIX_MANIFEST;
  readonly kind = 'chat' as const;
  private readonly context: BackendContext;
  private readonly connectClient: MatrixConnector;
  private readonly httpFetch: typeof globalThis.fetch;

  constructor(
    context: BackendContext,
    connectClient: MatrixConnector = connectMatrixClient,
    httpFetch: typeof globalThis.fetch = globalThis.fetch.bind(globalThis),
  ) {
    this.context = context;
    this.connectClient = connectClient;
    // The send path's transport, injected by tests. It is wrapped per permit in `openSender` and
    // never handed out unwrapped.
    this.httpFetch = httpFetch;
  }

  async listAccounts(options?: ListAccountsOptions): Promise<BackendAccount[]> {
    return visibleAccounts(this.context, listAccounts(this.context.secretsDir), options);
  }

  /** Unlink: the stored session goes, the indexed messages stay. */
  async removeAccount(accountId: string): Promise<void> {
    const path = accountPath(this.context.secretsDir, accountId);
    removeSecretFiles(path);
  }

  /**
   * The account's own user id, or a room only the account is in (a note-to-self room). The room
   * case asks the homeserver for the members right now; anything short of a clear "only you" —
   * an error, an invite pending, somebody else in it — is not self.
   */
  async isSelfAddress(accountId: string, to: string): Promise<boolean> {
    const account = (await this.listAccounts()).find((a) => a.id === accountId);
    if (account === undefined) return false;
    if (isOwnUserId(account.identity, to)) return true;
    if (!isRoomId(to)) return false;
    try {
      const { store, record, accessToken } = this.openAccount(accountId);
      try {
        return await roomHoldsOnly(
          { homeserver: record.homeserver, accessToken, fetch: readOnlyFetch(this.httpFetch) },
          record.userId,
          to,
        );
      } finally {
        store.close();
      }
    } catch {
      return false;
    }
  }

  /** Log in with a password or an access token. */
  addAccount(prompter: AccountPrompter): Promise<BackendAccount> {
    return loginMatrix(this.context, matrixPrompts(prompter), this.connectClient, this.httpFetch);
  }

  /** Open the account's secret file and read what a session needs from it. */
  private openAccount(accountId: string): {
    store: SecretStore;
    record: AccountRecord;
    accessToken: string;
  } {
    const path = accountPath(this.context.secretsDir, accountId);
    if (!existsSync(path)) throw new Error(fmt(_('no Matrix account {account} — {hint}'), { account: accountId, hint: reloginHint() }));
    const store = SecretStore.open(path);
    const record = readAccountRecord(store);
    const accessToken = readAccessToken(store);
    if (!record || !accessToken) {
      store.close();
      throw new Error(
        fmt(_('the Matrix account file {account} is incomplete — {hint}'), { account: accountId, hint: reloginHint() }),
      );
    }
    return { store, record, accessToken };
  }

  /**
   * The only way to get a send path: one PUT endpoint, for the permit's rooms only.
   *
   * No matrix-js-sdk and no sync — a cleartext send needs the homeserver URL and the access
   * token, nothing else. The read session built by `connect` has no sender and no way to reach
   * one: its fetch is `readOnlyFetch`, which refuses the send PUT for every room.
   *
   * `encrypt` is the live client's crypto, present only on the sender the daemon's own connection
   * hands out (ADR 0019 §1). Without it an encrypted room is refused, never sent in the clear.
   */
  private async senderOver(
    accountId: string,
    permit: SendPermit,
    encrypt?: MatrixEncrypt,
  ): Promise<MessageSender> {
    const { store, record, accessToken } = this.openAccount(accountId);
    // Opened before the first request and closed with the sender: the live client's transport
    // stays read-only outside this window, for every room outside the permit (ADR 0019 §5).
    const closeWindow = encrypt?.openSendWindow(permit.addresses) ?? ((): void => {});
    const api = matrixSendApi(
      {
        homeserver: record.homeserver,
        accessToken,
        userId: record.userId,
        // The plain transport, for everything the crypto does not carry: the media upload (the
        // ciphertext is just bytes), reactions, redactions, receipts, and the reads a send needs.
        fetch: sendFetch(this.httpFetch, permit.addresses),
      },
      encrypt,
    );
    return new MatrixSender(api, permit, async () => {
      closeWindow();
      store.close();
    });
  }

  async openSender(accountId: string, permit: SendPermit): Promise<MessageSender> {
    return this.senderOver(accountId, permit);
  }

  /**
   * The read-only download handle: plain GETs for media, through the read-only gate. Like
   * `openSender` it needs no sync and no crypto store, only the homeserver and the token.
   */
  async openAttachments(accountId: string): Promise<AttachmentFetcher> {
    const { store, record, accessToken } = this.openAccount(accountId);
    return new MatrixAttachments({
      homeserver: record.homeserver,
      accessToken,
      fetch: readOnlyFetch(this.httpFetch),
      onClose: () => store.close(),
    });
  }

  /** The read-only picture handle: plain GETs for a room's or a direct chat's thumbnail. */
  async openAvatars(accountId: string): Promise<AvatarSource> {
    const { store, record, accessToken } = this.openAccount(accountId);
    return new MatrixAvatars({
      homeserver: record.homeserver,
      accessToken,
      userId: record.userId,
      fetch: readOnlyFetch(this.httpFetch),
      onClose: () => store.close(),
    });
  }

  /** Open the account's client; the SDK's error text names the errcode, never the token. */
  private async openClient(accountId: string): Promise<{ store: SecretStore; api: MatrixApi; record: AccountRecord }> {
    const { store, record, accessToken } = this.openAccount(accountId);
    try {
      const api = await this.connectClient({ ...record, accessToken, store, accountId });
      return { store, api, record };
    } catch (err) {
      store.close();
      const reason = err instanceof Error ? err.message : String(err);
      // Adding the account again would help nothing here, and costs the person their keys.
      if (isTemporaryError(err)) {
        throw new Error(
          fmt(_('the Matrix account {account} cannot connect right now ({reason}) — the login is kept'), {
            account: record.userId,
            reason,
          }),
        );
      }
      // M_UNKNOWN_TOKEN is a device logged out elsewhere.
      const message = fmt(_('the Matrix account {account} is not usable ({reason}) — {hint}'), {
        account: record.userId,
        reason,
        hint: reloginHint(),
      });
      throw isLoggedOutError(err) || (err as { loggedOut?: unknown } | null)?.loggedOut === true ? new MatrixLoggedOutError(message) : new Error(message);
    }
  }

  /**
   * The connection a follow keeps open: the client's sync loop stays up after the first response,
   * and every catch-up reads history through a session of its own (a session caches its walks, a
   * stale cache would hide what arrived since). Closing that session does not stop the client.
   */
  async connectLive(accountId: string): Promise<MatrixLiveConnection> {
    const { store, api } = await this.openClient(accountId);
    const live = api.live;
    return {
      chatSession: () =>
        new MatrixChatSession(
          {
            userId: api.userId,
            listRooms: () => api.listRooms(),
            messages: (roomId, from, limit) => api.messages(roomId, from, limit),
            fetchEvent: (roomId, eventId) => api.fetchEvent(roomId, eventId),
            close: async () => {
              reportUndecryptable();
            },
          },
          secretStoreLedger(store),
        ),
      onArrival: (listener) => live?.onArrival(listener) ?? (() => {}),
      onClosed: (listener) => live?.onClosed((end) => listener(end.reason, end.loggedOut)),
      // The sender of THIS connection: the same plain transport as `openSender`, plus the crypto
      // of the client that is already running. It opens its own secret-file handle, so closing it
      // leaves this connection's one alone.
      openSender: (permit) => this.senderOver(accountId, permit, api.encrypt),
      close: async () => {
        try {
          await api.close();
        } finally {
          store.close();
        }
      },
    };
  }

  async connect(accountId: string): Promise<ChatSession> {
    const { store, api: connected } = await this.openClient(accountId);
    return new MatrixChatSession(
      {
        userId: connected.userId,
        listRooms: () => connected.listRooms(),
        messages: (roomId, from, limit) => connected.messages(roomId, from, limit),
        fetchEvent: (roomId, eventId) => connected.fetchEvent(roomId, eventId),
        close: async () => {
          try {
            await connected.close();
          } finally {
            reportUndecryptable();
            store.close();
          }
        },
      },
      secretStoreLedger(store),
    );
  }
}
