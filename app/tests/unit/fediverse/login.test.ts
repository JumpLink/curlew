import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FediverseBackend, findServer, GOTOSOCIAL_SCOPES, openLoopback, SCOPES } from '@curlew/fediverse';
import type { AccountPrompter } from '@curlew/protocol';

import {
  createSurfacePrompter,
  PromptCancelled,
  type PromptStep,
} from '../../../src/window/account-prompter.ts';

/** Signing in to a made-up server, with a made-up browser. */

const SERVER = 'https://social.example.org';

function fakeLogin(options: { accountDomain?: string; code?: string } = {}) {
  const requests: Array<{ path: string; fields: URLSearchParams; token: string | null }> = [];
  const fetch = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host !== 'social.example.org') {
      if (url.pathname === '/.well-known/webfinger' && url.host === 'example.org') {
        return Response.json({ links: [{ rel: 'self', href: `${SERVER}/users/anna` }] });
      }
      return new Response('<html>', { status: 404 });
    }
    const fields = new URLSearchParams(String(init?.body ?? ''));
    requests.push({ path: url.pathname, fields, token: new Headers(init?.headers).get('authorization') });
    switch (url.pathname) {
      case '/api/v2/instance':
        return Response.json({
          domain: 'social.example.org',
          ...(options.accountDomain
            ? {
                account_domain: options.accountDomain,
                source_url: 'https://codeberg.org/superseriousbusiness/gotosocial',
              }
            : {}),
        });
      case '/api/v1/apps':
        return Response.json({ client_id: 'cid', client_secret: 'csecret' });
      case '/oauth/token':
        return fields.get('code') === (options.code ?? 'good')
          ? Response.json({ access_token: 'tok' })
          : new Response('{"error":"no"}', { status: 400 });
      case '/oauth/revoke':
        return Response.json({});
      case '/api/v1/accounts/verify_credentials':
        return Response.json({ id: '1', acct: 'Anna' });
      default:
        return new Response(null, { status: 404 });
    }
  }) as typeof globalThis.fetch;
  return { fetch, requests, of: (path: string) => requests.filter((r) => r.path === path) };
}

async function withDir<T>(body: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-fediverse-login-'));
  try {
    return await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function failure(promise: Promise<unknown>): Promise<Error | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err as Error;
  }
}

/** A window whose person types the server, takes the browser and does `inBrowser` with the page. */
function windowPrompter(inBrowser: (page: URL) => void, choice = 'browser') {
  const steps: PromptStep[] = [];
  const prompter = createSurfacePrompter({
    present(step) {
      steps.push(step);
      if (step.kind === 'ask') step.submit(step.secret ? ' own-token ' : 'social.example.org');
      if (step.kind === 'choose') step.submit(choice);
      if (step.kind === 'link') inBrowser(new URL(step.url));
    },
  });
  return { prompter, steps };
}

export default async () => {
  await describe('fediverse server', async () => {
    await it('is found by name, by address and by handle', async () => {
      const { fetch } = fakeLogin();
      const plain = { server: SERVER, domain: 'social.example.org', scopes: SCOPES };
      expect(await findServer(fetch, ' social.example.org ')).toStrictEqual(plain);
      expect(await findServer(fetch, 'https://social.example.org/about')).toStrictEqual(plain);
      expect(await findServer(fetch, '@anna@social.example.org')).toStrictEqual(plain);
    });

    await it('is found through the handle when it runs under another name', async () => {
      const found = { server: SERVER, domain: 'example.org', scopes: SCOPES };
      expect(await findServer(fakeLogin().fetch, '@anna@example.org')).toStrictEqual(found);
      // GoToSocial says so itself, whatever was typed.
      const { fetch } = fakeLogin({ accountDomain: 'example.org' });
      expect(await findServer(fetch, 'social.example.org')).toStrictEqual({
        ...found,
        scopes: GOTOSOCIAL_SCOPES,
      });
    });

    await it('is refused when it is none, or not on https', async () => {
      const { fetch } = fakeLogin();
      for (const bad of ['', 'http://social.example.org', 'example.org', 'not a server']) {
        expect((await failure(findServer(fetch, bad))) !== null).toBe(true);
      }
    });
  });

  await describe('fediverse login', async () => {
    await it('brings the browser back to this computer and keeps the token to itself', async () => {
      await withDir(async (dir) => {
        const server = fakeLogin();
        let page: URL | null = null;
        const { prompter, steps } = windowPrompter((url) => {
          page = url;
          const back = new URL(url.searchParams.get('redirect_uri')!);
          // Something else on this computer knocks first and is not taken for the browser.
          void globalThis
            .fetch(`${back.origin}/favicon.ico`)
            .then((r) => r.text())
            .then(() => globalThis.fetch(`${back.href}?code=good&state=${url.searchParams.get('state')}`))
            .then((r) => r.text());
        });
        const backend = new FediverseBackend(
          { settings: {}, env: {}, secretsDir: dir },
          { fetch: server.fetch },
        );
        const account = await backend.addAccount(prompter);
        expect(account.identity).toBe('@anna@social.example.org');
        expect(page!.searchParams.get('scope')).toBe(SCOPES);
        const [token] = server.of('/oauth/token');
        expect(token.fields.get('redirect_uri')).toBe(page!.searchParams.get('redirect_uri'));
        expect((token.fields.get('code_verifier') ?? '').length >= 43).toBe(true);
        const shown = JSON.stringify([account, steps.filter((s) => s.kind === 'status')]);
        expect(/tok|csecret/.test(shown)).toBe(false);
        expect((await backend.listAccounts()).map((a) => a.id)).toStrictEqual([account.id]);

        await backend.removeAccount(account.id);
        expect((await backend.listAccounts()).length).toBe(0);
        expect(server.of('/oauth/revoke')[0].fields.get('token')).toBe('tok');
      });
    });

    await it('does not take an answer that belongs to another sign-in', async () => {
      await withDir(async (dir) => {
        const server = fakeLogin();
        const { prompter } = windowPrompter((url) => {
          void globalThis
            .fetch(`${url.searchParams.get('redirect_uri')}?code=good&state=other`)
            .then((r) => r.text());
        });
        const backend = new FediverseBackend(
          { settings: {}, env: {}, secretsDir: dir },
          { fetch: server.fetch },
        );
        expect((await failure(backend.addAccount(prompter))) !== null).toBe(true);
        expect(server.of('/oauth/token').length).toBe(0);
        expect((await backend.listAccounts()).length).toBe(0);
      });
    });

    await it('ends when the person leaves the page', async () => {
      await withDir(async (dir) => {
        const { prompter } = windowPrompter(() => setTimeout(() => prompter.cancel(), 1));
        let closed = false;
        const loopback: typeof openLoopback = async (text) => {
          const real = await openLoopback(text);
          return {
            ...real,
            close: () => {
              closed = true;
              real.close();
            },
          };
        };
        const backend = new FediverseBackend(
          { settings: {}, env: {}, secretsDir: dir },
          { fetch: fakeLogin().fetch, loopback },
        );
        expect((await failure(backend.addAccount(prompter))) instanceof PromptCancelled).toBe(true);
        expect(closed).toBe(true);
      });
    });

    await it('asks a terminal for the code the page shows', async () => {
      await withDir(async (dir) => {
        const server = fakeLogin({ code: 'typed' });
        const answers = ['social.example.org', ' typed '];
        const prompter: AccountPrompter = { ask: async () => answers.shift() ?? '', notify: () => {} };
        const backend = new FediverseBackend(
          { settings: {}, env: {}, secretsDir: dir },
          { fetch: server.fetch },
        );
        await backend.addAccount(prompter);
        expect(server.of('/api/v1/apps')[0].fields.get('redirect_uris')).toBe('urn:ietf:wg:oauth:2.0:oob');
      });
    });

    await it('takes a token the person made, and leaves it alone on removal', async () => {
      await withDir(async (dir) => {
        const server = fakeLogin();
        const { prompter } = windowPrompter(() => {}, 'token');
        const backend = new FediverseBackend(
          { settings: {}, env: {}, secretsDir: dir },
          { fetch: server.fetch },
        );
        const { id } = await backend.addAccount(prompter);
        expect(server.of('/api/v1/accounts/verify_credentials')[0].token).toBe('Bearer own-token');
        await backend.removeAccount(id);
        expect(server.of('/oauth/revoke').length).toBe(0);
      });
    });
  });
};
