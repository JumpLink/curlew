/**
 * The address the browser comes back to after a login: a server on this computer alone, for one
 * request (RFC 8252 §7.3). It answers with a short page and hands the query to the login.
 *
 * Only the path it was given counts. Anything else on the machine that asks gets a 404, and the login's
 * `state` decides whether an answer belongs to it.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Loopback {
  /** What the browser is sent to. */
  redirectUri: string;
  /** The query of the first request to that address. */
  answer: Promise<URLSearchParams>;
  close(): void;
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

/** `text` is the one sentence the browser shows afterwards. */
export type OpenLoopback = (text: string) => Promise<Loopback>;

export const openLoopback: OpenLoopback = async (text) => {
  let settle: (query: URLSearchParams) => void = () => {};
  const answer = new Promise<URLSearchParams>((resolve) => {
    settle = resolve;
  });
  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const ours = request.method === 'GET' && url.pathname === '/' && url.search !== '';
    response.writeHead(ours ? 200 : 404, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      // The address holds the code: it must not travel on.
      'referrer-policy': 'no-referrer',
      connection: 'close',
    });
    response.end(
      ours
        ? `<!doctype html><meta name="viewport" content="width=device-width"><title>Curlew</title><p>${escapeHtml(text)}</p>`
        : '',
    );
    if (ours) settle(url.searchParams);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return { redirectUri: `http://127.0.0.1:${port}/`, answer, close: () => void server.close() };
};
