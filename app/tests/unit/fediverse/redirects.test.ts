/**
 * What a redirect does to the requests of this backend, with the runtime's own `fetch` and two
 * servers on this machine. A made-up `fetch` cannot show it: on GJS the HTTP library underneath
 * once followed every redirect by itself, whatever `redirect` said (gjsify#2960).
 */

import { describe, expect, it } from '@gjsify/unit';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { call, FediverseAttachments, findServer } from '@curlew/fediverse';
import type { ByteSink } from '@curlew/protocol';

interface Seen {
  path: string;
  token: string | undefined;
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** `from` sends everything on to `to`, which answers like a server and notes what reached it. */
async function withRedirect(body: (urls: { from: string; to: string; seen: Seen[] }) => Promise<void>) {
  const seen: Seen[] = [];
  const target = createServer((request, response) => {
    seen.push({ path: request.url ?? '', token: request.headers.authorization });
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end('{"domain":"example.org"}');
  });
  const to = await listen(target);
  const door = createServer((request, response) => {
    response.writeHead(302, { Location: `${to}${request.url}` });
    response.end();
  });
  try {
    await body({ from: await listen(door), to, seen });
  } finally {
    for (const server of [door, target]) {
      server.closeAllConnections?.();
      server.close();
    }
  }
}

const refused = (promise: Promise<unknown>): Promise<boolean> =>
  promise.then(
    () => false,
    () => true,
  );

export default async () => {
  await describe('fediverse redirects', async () => {
    await it('never takes a request with the token to another server', async () => {
      await withRedirect(async ({ from, seen }) => {
        const connection = { server: from, accessToken: 'secret', fetch: globalThis.fetch };
        expect(await refused(call(connection, '/api/v1/conversations', { method: 'GET' }))).toBe(true);
        expect(seen).toStrictEqual([]);
      });
    });

    await it('checks where a file is redirected to before it asks there', async () => {
      await withRedirect(async ({ from, seen }) => {
        const files = new FediverseAttachments(globalThis.fetch, from);
        const sink = { write: () => {}, close: () => {} } as unknown as ByteSink;
        const file = { kind: 'image', handle: JSON.stringify({ url: `${from}/a.png` }) };
        const fetched = files.fetchAttachment(
          { backend: 'fediverse', accountId: 'a' },
          file as Parameters<typeof files.fetchAttachment>[1],
          sink,
          { maxBytes: 100 },
        );
        expect(await refused(fetched)).toBe(true);
        expect(seen).toStrictEqual([]);
      });
    });

    await it('takes the server a name leads to, so that nothing later needs a redirect', async () => {
      await withRedirect(async ({ from, to }) => {
        const found = await findServer(globalThis.fetch, from);
        expect([found.server, found.domain]).toStrictEqual([to, 'example.org']);
      });
    });
  });
};
