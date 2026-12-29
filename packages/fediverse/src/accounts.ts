/**
 * Fediverse accounts are secret files: one `<account id>.db` per account in the backend's secrets
 * directory (`SecretStore`: 0600 in 0700, backup tier `secret`). It holds the handle, the server and the
 * access token, and the app registration the token was issued to, which is needed to revoke it.
 */

import { _, type BackendAccount, fmt, normalizeAddress } from '@curlew/protocol';
import { SecretStore, stableId } from '@curlew/store';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ACCOUNT_ID = /^fediverse-[0-9a-z]+$/;
const ACCOUNT_NAMESPACE = 'curlew.account';
const LOGIN_NAMESPACE = 'fediverse.login';

export interface FediverseLogin {
  /** `@name@server`, as other people write it. */
  handle: string;
  /** The server's name in handles; the server itself may run under another one. */
  domain: string;
  /** Where the API is, without a trailing slash. */
  server: string;
  accessToken: string;
  /** The app the token was issued to; null for a token the person brought. */
  app: { clientId: string; clientSecret: string } | null;
}

export function accountIdFor(handle: string): string {
  return stableId('fediverse-', handle);
}

export function accountPath(secretsDir: string, accountId: string): string {
  if (!ACCOUNT_ID.test(accountId)) {
    throw new Error(fmt(_('not a Fediverse account id: {account}'), { account: accountId }));
  }
  return join(secretsDir, `${accountId}.db`);
}

export function isOwnHandle(identity: string, to: string): boolean {
  return normalizeAddress('fediverse', to) === identity;
}

export function writeLogin(secretsDir: string, login: FediverseLogin): BackendAccount {
  const id = accountIdFor(login.handle);
  const store = SecretStore.open(accountPath(secretsDir, id));
  try {
    const value = (key: string, text: string | null) => ({ namespace: LOGIN_NAMESPACE, key, value: text });
    store.apply([
      { namespace: ACCOUNT_NAMESPACE, key: 'identity', value: login.handle },
      value('domain', login.domain),
      value('server', login.server),
      value('token', login.accessToken),
      value('clientId', login.app?.clientId ?? null),
      value('clientSecret', login.app?.clientSecret ?? null),
    ]);
  } finally {
    store.close();
  }
  return { id, identity: login.handle, provider: 'Fediverse' };
}

/** Open the account's file. The caller closes the store. */
export function openLogin(secretsDir: string, accountId: string): { store: SecretStore; login: FediverseLogin } {
  const path = accountPath(secretsDir, accountId);
  const hint = _('add the account again in Accounts');
  if (!existsSync(path)) {
    throw new Error(fmt(_('no Fediverse account {account} — {hint}'), { account: accountId, hint }));
  }
  const store = SecretStore.open(path);
  const read = (key: string): string | null => store.get(LOGIN_NAMESPACE, key);
  const handle = store.get(ACCOUNT_NAMESPACE, 'identity');
  const [domain, server, accessToken] = [read('domain'), read('server'), read('token')];
  if (!handle || !domain || !server || !accessToken) {
    store.close();
    throw new Error(fmt(_('the Fediverse account {account} is incomplete — {hint}'), { account: accountId, hint }));
  }
  const [clientId, clientSecret] = [read('clientId'), read('clientSecret')];
  const app = clientId && clientSecret ? { clientId, clientSecret } : null;
  return { store, login: { handle, domain, server, accessToken, app } };
}

export function listAccounts(secretsDir: string): BackendAccount[] {
  if (!existsSync(secretsDir)) return [];
  const accounts: BackendAccount[] = [];
  for (const file of readdirSync(secretsDir).sort()) {
    const id = file.endsWith('.db') ? file.slice(0, -3) : null;
    if (!id || !ACCOUNT_ID.test(id)) continue;
    const store = SecretStore.open(join(secretsDir, file));
    try {
      accounts.push({ id, identity: store.get(ACCOUNT_NAMESPACE, 'identity') ?? id, provider: 'Fediverse' });
    } finally {
      store.close();
    }
  }
  return accounts;
}
