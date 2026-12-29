/**
 * The Fediverse backend — a `chat` driver behind the same port as every other backend, loaded only
 * through the registry (ADR 0029). Read-only: `FediverseApi` has no request that writes.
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
} from '@curlew/protocol';
import { removeSecretFiles } from '@curlew/store';
import { accountPath, type FediverseLogin, isOwnHandle, listAccounts, openLogin } from './accounts.ts';
import { createFediverseApi, type FediverseApi } from './api.ts';
import { FediverseAttachments, FediverseAvatars } from './attachments.ts';
import { type LoginDeps, loginFediverse, revokeLogin } from './login.ts';
import { FEDIVERSE_MANIFEST } from './manifest.ts';
import { FediverseChatSession } from './session.ts';
import { secretStateStore } from './state.ts';

export class FediverseBackend implements ChatBackend {
  readonly manifest = FEDIVERSE_MANIFEST;
  readonly kind = 'chat' as const;
  private readonly context: BackendContext;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly loopback: LoginDeps['loopback'];

  constructor(context: BackendContext, deps: LoginDeps = {}) {
    this.context = context;
    this.fetchFn = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.loopback = deps.loopback;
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

  async openAttachments(accountId: string): Promise<AttachmentFetcher> {
    return new FediverseAttachments(this.fetchFn, this.read(accountId).server);
  }

  async openAvatars(accountId: string): Promise<AvatarSource> {
    const login = this.read(accountId);
    return new FediverseAvatars(this.api(login), this.fetchFn, login.server);
  }
}
