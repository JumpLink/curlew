/**
 * The Fediverse backend — a `chat` driver behind the same port as every other backend, loaded only
 * through the registry (ADR 0029). A sync gets a `FediverseApi`, which has no request that writes;
 * the one that does is made in `openSender` alone.
 */

import { visibleAccounts } from '@curlew/protocol';
import type {
  AccountPrompter,
  AttachmentFetcher,
  AvatarSource,
  BackendAccount,
  BackendContext,
  ChatBackend,
  ChatSession,
  ListAccountsOptions,
  MessageSender,
  SendBackend,
  SendPermit,
} from '@curlew/protocol';
import { removeSecretFiles } from '@curlew/store';
import { accountPath, type FediverseLogin, isOwnHandle, listAccounts, openLogin } from './accounts.ts';
import { createFediverseApi, type FediverseApi } from './api.ts';
import { FediverseAttachments, FediverseAvatars } from './attachments.ts';
import { FediverseLive, type LiveEnd, type LiveSocket, type LiveTimes, type OpenSocket } from './live.ts';
import { type LoginDeps, loginFediverse, revokeLogin } from './login.ts';
import { FEDIVERSE_MANIFEST } from './manifest.ts';
import { FediverseSender } from './sender.ts';
import { FediverseChatSession } from './session.ts';
import { reopeningStateStore, secretStateStore } from './state.ts';
import { createFediverseWriteApi } from './write-api.ts';

export interface FediverseDeps extends LoginDeps {
  openSocket?: OpenSocket;
  times?: Partial<LiveTimes>;
}

/** The connection the daemon keeps: wake-ups, and a fresh read-only session for every catch-up. */
export interface FediverseLiveConnection {
  chatSession(): ChatSession;
  onArrival(listener: () => void): () => void;
  onClosed(listener: LiveEnd): void;
  close(): Promise<void>;
}

/** The token goes in as the subprotocol, not into the address, which servers and proxies write to logs. */
const openWebSocket: OpenSocket = (url, token) => new WebSocket(url, [token]) as unknown as LiveSocket;

export class FediverseBackend implements ChatBackend, SendBackend {
  readonly manifest = FEDIVERSE_MANIFEST;
  readonly kind = 'chat' as const;
  private readonly context: BackendContext;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly loopback: LoginDeps['loopback'];
  private readonly openSocket: OpenSocket;
  private readonly times: Partial<LiveTimes> | undefined;

  constructor(context: BackendContext, deps: FediverseDeps = {}) {
    this.context = context;
    this.fetchFn = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.loopback = deps.loopback;
    this.openSocket = deps.openSocket ?? openWebSocket;
    this.times = deps.times;
  }

  async listAccounts(options?: ListAccountsOptions): Promise<BackendAccount[]> {
    return visibleAccounts(this.context, listAccounts(this.context.secretsDir), options);
  }

  addAccount(prompter: AccountPrompter): Promise<BackendAccount> {
    return loginFediverse(this.context, prompter, { fetch: this.fetchFn, loopback: this.loopback });
  }

  /** Unlink: the login ends on the server and here; the indexed messages stay. */
  async removeAccount(accountId: string): Promise<void> {
    const path = accountPath(this.context.secretsDir, accountId);
    let login: FediverseLogin | null = null;
    try {
      login = this.read(accountId);
    } catch {
      // A broken file names nothing to revoke, and must still be removable.
    }
    removeSecretFiles(path);
    if (login) await revokeLogin(login, this.fetchFn);
  }

  async isSelfAddress(accountId: string, to: string): Promise<boolean> {
    const account = (await this.listAccounts()).find((a) => a.id === accountId);
    return account !== undefined && isOwnHandle(account.identity, to);
  }

  private read(accountId: string): FediverseLogin {
    const { store, login } = openLogin(this.context.secretsDir, accountId);
    store.close();
    return login;
  }

  private api({ server, accessToken }: FediverseLogin): FediverseApi {
    return createFediverseApi({ server, accessToken, fetch: this.fetchFn });
  }

  async connect(accountId: string): Promise<ChatSession> {
    const { store, login } = openLogin(this.context.secretsDir, accountId);
    return new FediverseChatSession(this.api(login), login, secretStateStore(store), () => store.close());
  }

  /** What a follow keeps open. It hands out the same read-only session as `connect`. */
  async connectLive(accountId: string): Promise<FediverseLiveConnection> {
    const login = this.read(accountId);
    const api = this.api(login);
    const live = new FediverseLive(api, login.server, this.times);
    await live.start(login.accessToken, this.openSocket);
    const remembered = { deleted: live.deleted, newest: new Map() };
    const state = reopeningStateStore(() => openLogin(this.context.secretsDir, accountId).store);
    return {
      chatSession: () => new FediverseChatSession(api, login, state, undefined, remembered),
      onArrival: (listener) => live.onArrival(listener),
      onClosed: (listener) => live.onClosed(listener),
      close: async () => live.close(),
    };
  }

  async openSender(accountId: string, permit: SendPermit): Promise<MessageSender> {
    const login = this.read(accountId);
    const { server, accessToken } = login;
    const write = createFediverseWriteApi({ server, accessToken, fetch: this.fetchFn });
    return new FediverseSender(this.api(login), write, login, permit);
  }

  async openAttachments(accountId: string): Promise<AttachmentFetcher> {
    return new FediverseAttachments(this.fetchFn, this.read(accountId).server);
  }

  async openAvatars(accountId: string): Promise<AvatarSource> {
    const login = this.read(accountId);
    return new FediverseAvatars(this.api(login), this.fetchFn, login.server);
  }
}
