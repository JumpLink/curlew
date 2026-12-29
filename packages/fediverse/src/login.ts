/**
 * Adding a Fediverse account (ADR 0029 §2): the person signs in at their own server, in their own
 * browser, and curlew gets a token. No password passes through curlew.
 *
 * A window opens the page and the browser comes back to a loopback address. A terminal may run on
 * another computer than the browser, so there the server shows a code to paste. A server that offers
 * neither can still be used with a token the person made there.
 */

import { _, type AccountPrompter, type BackendAccount, type BackendContext, chooseOption, fmt, normalizeAddress } from '@curlew/protocol';
import { ensurePrivateDir } from '@curlew/store';
import { createHash, randomBytes } from 'node:crypto';
import { type FediverseLogin, writeLogin } from './accounts.ts';
import { type ApiAccount, isAllowedServer, REQUEST_TIMEOUT_MS } from './api.ts';
import { handleOf } from './handle.ts';
import { openLoopback, type OpenLoopback } from './loopback.ts';

/**
 * What curlew asks for: reading and answering direct messages. The writing scopes are asked for now, so
 * that nobody has to log in a second time once curlew sends; a grant still decides over every send.
 */
const WRITING = ['write:statuses', 'write:media', 'write:conversations', 'write:favourites'];
export const SCOPES = ['read:accounts', 'read:statuses', 'read:notifications', 'read:search', ...WRITING].join(' ');

/**
 * GoToSocial opens the socket for live updates only to a login that may read everything; with the
 * narrow scopes it answers 403 (0.22.6). Curlew reads nothing more with it.
 */
export const GOTOSOCIAL_SCOPES = ['read', ...WRITING].join(' ');

/** The server shows the code instead of sending the browser anywhere. */
const SHOW_CODE = 'urn:ietf:wg:oauth:2.0:oob';

type Fetch = typeof globalThis.fetch;

interface Answer {
  /** Where the answer came from, after any redirect. */
  url: string;
  body: Record<string, unknown>;
}

/** One JSON request, or null when the answer is not a success. The body of a refusal is never shown. */
async function ask(fetch: Fetch, url: string, init: RequestInit): Promise<Answer | null> {
  const response = await fetch(url, {
    ...init,
    headers: { Accept: 'application/json', ...(init.headers as Record<string, string> | undefined) },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  const body: unknown = await response.json().catch(() => null);
  if (body === null || typeof body !== 'object') return null;
  return { url: response.url || url, body: body as Record<string, unknown> };
}

/** A request of the sign-in. It carries secrets, so it goes to the server that was found and to no other. */
async function request(fetch: Fetch, url: string, init: RequestInit = {}): Promise<Record<string, unknown> | null> {
  return (await ask(fetch, url, { ...init, redirect: 'error' }))?.body ?? null;
}

const form = (fields: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

const word = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export interface FediverseServer {
  /** Where the API is, without a trailing slash. */
  server: string;
  /** The server's name in handles. */
  domain: string;
  /** What a sign-in asks this server for. */
  scopes: string;
}

async function askInstance(fetch: Fetch, origin: string): Promise<FediverseServer | null> {
  const answer = await ask(fetch, `${origin}/api/v2/instance`, { redirect: 'follow' }).catch(() => null);
  if (answer === null) return null;
  const { body: instance } = answer;
  // `example.org` may send one on to `social.example.org`. That is the server then: nothing later follows a redirect.
  const home = new URL(answer.url);
  if (!isAllowedServer(home)) return null;
  // Mastodon's `domain` is the name in handles. GoToSocial's is the host, with the other one beside it.
  const domain = word(instance.account_domain) ?? word(instance.domain) ?? home.host;
  const isGoToSocial = /gotosocial/i.test(word(instance.source_url) ?? '');
  return { server: home.origin, domain: domain.toLowerCase(), scopes: isGoToSocial ? GOTOSOCIAL_SCOPES : SCOPES };
}

/**
 * The server behind what was typed: `example.org`, a web address, or a whole handle. Handles may use
 * another name than the server runs under; WebFinger tells, and only for a handle.
 */
export async function findServer(fetch: Fetch, typed: string): Promise<FediverseServer> {
  const handle = normalizeAddress('fediverse', typed);
  const name = handle ? handle.slice(handle.lastIndexOf('@') + 1) : typed.trim().replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(name) ? name : `https://${name}`);
  } catch {
    throw new Error(_('not a server — expected a name like example.org'));
  }
  if (!name || !isAllowedServer(url)) throw new Error(_('not a server — expected a name like example.org'));
  const direct = await askInstance(fetch, url.origin);
  if (direct) return direct;
  if (handle) {
    const resource = encodeURIComponent(`acct:${handle.slice(1)}`);
    const webFinger = `${url.origin}/.well-known/webfinger?resource=${resource}`;
    const finger = (await ask(fetch, webFinger, { redirect: 'follow' }).catch(() => null))?.body;
    const links = Array.isArray(finger?.links) ? (finger.links as Array<Record<string, unknown>>) : [];
    const self = word(links.find((link) => link.rel === 'self')?.href);
    const home = self === null ? null : new URL(self);
    if (home && isAllowedServer(home)) {
      const found = await askInstance(fetch, home.origin);
      if (found) return { ...found, domain: url.host };
    }
  }
  throw new Error(
    fmt(_('{server} does not answer like a Mastodon or GoToSocial server'), { server: url.host }),
  );
}

interface Token {
  accessToken: string;
  app: FediverseLogin['app'];
}

export interface LoginDeps {
  fetch?: Fetch;
  loopback?: OpenLoopback;
}

/** The browser login. With `openLink` the browser comes back by itself, else the person pastes a code. */
async function browserLogin(
  prompter: AccountPrompter,
  { server, scopes }: FediverseServer,
  fetch: Fetch,
  listen: OpenLoopback,
): Promise<Token> {
  const loopback = prompter.openLink
    ? await listen(_('Curlew has your sign-in. You can close this page.'))
    : null;
  try {
    const redirectUri = loopback?.redirectUri ?? SHOW_CODE;
    const registered = await request(
      fetch,
      `${server}/api/v1/apps`,
      form({
        client_name: 'Curlew',
        redirect_uris: redirectUri,
        scopes,
        website: 'https://github.com/JumpLink/curlew',
      }),
    );
    const clientId = word(registered?.client_id);
    const clientSecret = word(registered?.client_secret);
    if (!clientId || !clientSecret) throw new Error(_('the server does not let Curlew register for a sign-in'));

    const state = randomBytes(24).toString('base64url');
    // GoToSocial ignores the challenge (ADR 0029), Mastodon checks it.
    const verifier = randomBytes(48).toString('base64url');
    const page = `${server}/oauth/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: scopes,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    })}`;

    let code: string | null;
    if (loopback && prompter.openLink) {
      const left = prompter.openLink(page, _('Sign in on your server in the browser, then come back here.'));
      const answer = await Promise.race([loopback.answer, left]);
      if (answer.get('state') !== state) throw new Error(_('the answer does not belong to this sign-in — try again'));
      code = answer.get('code');
    } else {
      prompter.notify(fmt(_('Open this page in your browser and allow the access:\n{url}'), { url: page }));
      code = (await prompter.ask(_('Code shown by the server'), { secret: true })).trim();
    }
    if (!code) throw new Error(_('the sign-in was not allowed'));
    const issued = await request(
      fetch,
      `${server}/oauth/token`,
      form({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    );
    const accessToken = word(issued?.access_token);
    if (!accessToken) throw new Error(_('the server did not complete the sign-in — try again'));
    return { accessToken, app: { clientId, clientSecret } };
  } finally {
    loopback?.close();
  }
}

/** End the login on the server too. Best effort: without it the token only lies unused. */
export async function revokeLogin(login: FediverseLogin, fetch: Fetch): Promise<void> {
  if (!login.app) return;
  await request(
    fetch,
    `${login.server}/oauth/revoke`,
    form({ client_id: login.app.clientId, client_secret: login.app.clientSecret, token: login.accessToken }),
  ).catch(() => null);
}

export async function loginFediverse(
  context: BackendContext,
  prompter: AccountPrompter,
  deps: LoginDeps = {},
): Promise<BackendAccount> {
  const fetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const typed = await prompter.ask(_('Your server or address (example.org or @name@example.org)'));
  prompter.notify(_('Looking for the server…'));
  const found = await findServer(fetch, typed);
  const { server, domain } = found;
  const way = await chooseOption<'browser' | 'token'>(prompter, _('How do you want to sign in?'), [
    { id: 'browser', title: _('In the Browser'), subtitle: _('Your password stays with your server') },
    { id: 'token', title: _('Access Token'), subtitle: _('One you created in the settings of your server') },
  ]);
  const token: Token =
    way === 'browser'
      ? await browserLogin(prompter, found, fetch, deps.loopback ?? openLoopback)
      : { accessToken: (await prompter.ask(_('Access token'), { secret: true })).trim(), app: null };

  const own = (await request(fetch, `${server}/api/v1/accounts/verify_credentials`, {
    headers: { Authorization: `Bearer ${token.accessToken}` },
  })) as Partial<ApiAccount> | null;
  const acct = word(own?.acct);
  if (!acct) throw new Error(_('the server did not accept this sign-in'));
  const login: FediverseLogin = { handle: handleOf(acct, domain), domain, server, ...token };
  ensurePrivateDir(context.secretsDir);
  const account = writeLogin(context.secretsDir, login);
  prompter.notify(fmt(_('Signed in as {handle}.'), { handle: login.handle }));
  return account;
}
