import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  accountIdFor,
  FediverseBackend,
  type LiveSocket,
  type LiveTimes,
  streamingUrl,
  writeLogin,
} from '@curlew/fediverse';
import { runDeliveryDaemon } from '../../../src/core/actions/daemon.ts';
import { followAccount } from '../../../src/core/actions/follow.ts';
import { freshDb } from '../store/fixtures.ts';
import { until } from '../wait.ts';
import { BEN, CORA, FakeServer, ME, SERVER, TOKEN } from './fake-server.ts';

/** Following a Fediverse account (ADR 0029 §8): the socket only wakes, the sync writes. Synthetic data. */

const ACCOUNT = accountIdFor(ME);

/** What the server's side of one socket can do. */
class FakeSocket implements LiveSocket {
  onopen: LiveSocket['onopen'] = null;
  onmessage: LiveSocket['onmessage'] = null;
  onclose: LiveSocket['onclose'] = null;
  onerror: LiveSocket['onerror'] = null;
  readonly sent: string[] = [];
  closed = false;
  readonly url: string;
  readonly token: string;

  constructor(url: string, token: string) {
    this.url = url;
    this.token = token;
  }
  send(text: string): void {
    this.sent.push(text);
  }
  close(): void {
    this.closed = true;
  }
  open(): void {
    this.onopen?.({} as never);
  }
  end(code = 1006): void {
    this.onerror?.({} as never);
    this.onclose?.({ code });
  }
  say(event: string, payload: unknown): void {
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    this.onmessage?.({ data: JSON.stringify({ stream: ['x'], event, payload: text }) });
  }
}

type Answer = 'open' | 'refuse' | 'hang';

interface Rig {
  server: FakeServer;
  backend: FediverseBackend;
  sockets: FakeSocket[];
}

async function rig(
  answer: Answer,
  times: Partial<LiveTimes>,
  body: (r: Rig) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-fediverse-live-'));
  const server = new FakeServer();
  const sockets: FakeSocket[] = [];
  try {
    writeLogin(dir, { handle: ME, domain: 'example.org', server: SERVER, accessToken: TOKEN, app: null });
    const backend = new FediverseBackend(
      { settings: {}, env: {}, secretsDir: dir },
      {
        fetch: server.fetch,
        times: { deletionMs: 5, graceMs: 20, ...times },
        openSocket: (url, token) => {
          const socket = new FakeSocket(url, token);
          sockets.push(socket);
          if (answer !== 'hang') setTimeout(() => (answer === 'open' ? socket.open() : socket.end()), 1);
          return socket;
        },
      },
    );
    await body({ server, backend, sockets });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Follow until `body` is done; the log lines and the texts in the index are what it looks at. */
async function followed(
  { backend }: Rig,
  body: (f: { logs: string[]; texts: () => string[]; catchUps: () => number }) => Promise<void>,
) {
  const controller = new AbortController();
  const db = freshDb();
  const logs: string[] = [];
  const running = followAccount({
    db,
    backend,
    backendName: 'fediverse',
    accountId: ACCOUNT,
    open: (id) => backend.connectLive(id),
    permit: { account: ACCOUNT, addresses: [] },
    signal: controller.signal,
    log: (line) => logs.push(line),
    onWrite: () => {},
    holder: 'pid-me',
    leaseIntervalMs: 1000,
    minGapMs: 0,
    sleep: async () => {},
  });
  try {
    await body({
      logs,
      texts: () =>
        (
          db.prepare('SELECT body FROM conversation_messages ORDER BY remote_seq').all() as Array<{
            body: string;
          }>
        ).map((row) => row.body),
      catchUps: () => logs.filter((l) => l.includes('catch-up wrote')).length,
    });
  } finally {
    controller.abort();
    await running;
    db.close();
  }
  return running;
}

const LATER = { checkMs: 60_000, pollMs: 60_000, catchUpMs: 60_000 };

export default async () => {
  await describe('the address of the live updates', async () => {
    await it('takes the host the server names, and only an encrypted one', async () => {
      const path = '/api/v1/streaming?stream=user:notification';
      expect(streamingUrl(SERVER, null)).toBe(`wss://social.example.org${path}`);
      expect(streamingUrl(SERVER, 'wss://stream.example.org')).toBe(`wss://stream.example.org${path}`);
      expect(streamingUrl(SERVER, 'wss://stream.example.org/masto/')).toBe(
        `wss://stream.example.org/masto${path}`,
      );
      for (const bad of [
        'ws://stream.example.org',
        'https://stream.example.org',
        'wss://a:b@example.org',
        '',
      ]) {
        expect(streamingUrl(SERVER, bad)).toBe(`wss://social.example.org${path}`);
      }
      // A test server on this computer has no certificate, whatever it says about itself.
      expect(streamingUrl('http://127.0.0.1:18080', 'wss://localhost:18080')).toBe(
        `ws://127.0.0.1:18080${path}`,
      );
    });
  });

  await describe('following a Fediverse account', async () => {
    await it('catches up when the socket says something changed', async () => {
      await rig('open', LATER, async (r) => {
        const { server, sockets } = r;
        server.post({ from: BEN, to: [ME], text: 'first', time: 1 });
        await followed(r, async ({ logs, texts, catchUps }) => {
          await until(() => texts().length === 1);
          expect(texts()).toStrictEqual(['first']);
          // The token travels as the subprotocol, never in an address or a log line.
          expect(sockets[0].token).toBe(TOKEN);
          expect(sockets[0].url.includes(TOKEN)).toBe(false);
          expect(sockets[0].sent).toStrictEqual(['{"type":"subscribe","stream":"direct"}']);

          server.post({ from: BEN, to: [ME], text: 'second', time: 2 });
          sockets[0].say('conversation', {});
          await until(() => texts().length === 2);
          expect(texts()).toStrictEqual(['first', 'second']);

          const before = catchUps();
          sockets[0].say('notification', { id: 'n0009', type: 'follow' });
          sockets[0].say('update', {});
          sockets[0].onmessage?.({ data: 'not json' });
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(catchUps()).toBe(before);
          expect(logs.join('\n').includes('first')).toBe(false);
          expect(logs.join('\n').includes(TOKEN)).toBe(false);
        });
        expect(sockets.length).toBe(1);
        expect(sockets[0].closed).toBe(true);
      });
    });

    await it('takes out a message the server says was deleted, and counts it once', async () => {
      await rig('open', LATER, async (r) => {
        const { server, sockets } = r;
        server.post({ from: BEN, to: [ME], text: 'stays', time: 1 });
        const gone = server.post({ from: BEN, to: [ME], text: 'goes', time: 2 });
        server.post({ from: CORA, to: [ME], text: 'other chat', time: 3 });
        await followed(r, async ({ logs, texts }) => {
          await until(() => texts().length === 3);
          server.statuses.delete(gone);
          sockets[0].say('delete', gone);
          // Somebody's public post, which is in no chat.
          sockets[0].say('delete', 'unknown');
          await until(() => texts().length === 2);
          expect(texts()).toStrictEqual(['stays', 'other chat']);
          expect(logs.filter((l) => l.includes('1 removed')).length).toBe(1);
        });
      });
    });

    await it('notices that a newest message is gone when the server does not say so', async () => {
      await rig('open', LATER, async (r) => {
        const { server, sockets } = r;
        const first = server.post({ from: BEN, to: [ME], text: 'stays', time: 1 });
        const second = server.post({ from: BEN, to: [ME], text: 'goes', time: 2, replyTo: first });
        const only = server.post({ from: CORA, to: [ME], text: 'goes too', time: 3 });
        await followed(r, async ({ texts }) => {
          await until(() => texts().length === 3);
          server.statuses.delete(second);
          server.statuses.delete(only);
          sockets[0].say('conversation', '{}');
          await until(() => texts().length === 1);
          expect(texts()).toStrictEqual(['stays']);
          const asked = server.requests.length;
          sockets[0].say('conversation', '{}');
          await until(() => server.requests.length > asked);
          expect(server.requests.slice(asked).some((path) => path.includes('/statuses/'))).toBe(false);
        });
      });
    });

    await it('connects again when the socket closes', async () => {
      await rig('open', LATER, async (r) => {
        await followed(r, async ({ logs }) => {
          await until(() => logs.some((l) => l.endsWith('connected')));
          r.sockets[0].end(1001);
          await until(() => logs.filter((l) => l.endsWith('connected')).length === 2);
          expect(r.sockets.length).toBe(2);
          expect(logs.some((l) => l.includes('stream closed (1001)'))).toBe(true);
        });
      });
    });

    await it('stops for good when the server ended the login', async () => {
      await rig('open', LATER, async (r) => {
        let ended = false;
        const result = await followed(r, async ({ logs }) => {
          await until(() => logs.some((l) => l.endsWith('connected')));
          r.server.overrides.push(['/api/', () => new Response('', { status: 401 })]);
          r.sockets[0].end();
          await until(() => logs.some((l) => l.includes('logged out')));
          ended = true;
        });
        expect(ended).toBe(true);
        expect(result.loggedOut).toBe(true);
      });
    });

    await it('notices a socket that went silent', async () => {
      await rig('open', { ...LATER, checkMs: 10 }, async (r) => {
        await followed(r, async ({ logs, texts }) => {
          await until(() => logs.some((l) => l.endsWith('connected')));
          // The server has news, the socket does not say so.
          r.server.post({ from: BEN, to: [ME], text: 'missed', time: 1 });
          await until(() => logs.some((l) => l.includes('stream went silent')));
          await until(() => texts().length === 1);
          expect(texts()).toStrictEqual(['missed']);
          expect(r.sockets[0].closed).toBe(true);
        });
      });
    });

    await it('leaves a socket alone that only has nothing to say', async () => {
      await rig('open', { ...LATER, checkMs: 5 }, async (r) => {
        r.server.post({ from: BEN, to: [ME], text: 'old', time: 1 });
        await followed(r, async ({ texts }) => {
          await until(() => texts().length === 1);
          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(r.sockets.length).toBe(1);
          expect(r.sockets[0].closed).toBe(false);
        });
      });
    });

    for (const answer of ['refuse', 'hang'] as const) {
      await it(`asks regularly when the server ${answer === 'refuse' ? 'refuses' : 'never opens'} a socket`, async () => {
        await rig(answer, { ...LATER, openMs: 15, pollMs: 10 }, async (r) => {
          await followed(r, async ({ logs, texts }) => {
            await until(() => logs.some((l) => l.endsWith('connected')));
            r.server.post({ from: BEN, to: [ME], text: 'found', time: 1 });
            await until(() => texts().length === 1);
            expect(texts()).toStrictEqual(['found']);
            expect(r.sockets.length).toBe(1);
          });
        });
      });
    }

    await it('catches up now and then without any sign of news', async () => {
      await rig('open', { ...LATER, checkMs: 5, catchUpMs: 10 }, async (r) => {
        await followed(r, async ({ texts }) => {
          // An own message from another client: no notification, and on GoToSocial no event either.
          r.server.post({ from: ME, to: [BEN], text: 'from my phone', time: 1 });
          await until(() => texts().length === 1);
          expect(texts()).toStrictEqual(['from my phone']);
        });
      });
    });

    await it('is part of the daemon', async () => {
      await rig('open', LATER, async ({ backend, server }) => {
        server.post({ from: BEN, to: [ME], text: 'hello', time: 1 });
        const dir = mkdtempSync(join(tmpdir(), 'curlew-fediverse-daemon-'));
        const controller = new AbortController();
        const logs: string[] = [];
        try {
          const run = runDeliveryDaemon({
            backends: [],
            xmpp: null,
            matrix: null,
            telegram: null,
            fediverse: backend,
            signal: controller.signal,
            log: (line) => logs.push(line),
            dbPath: join(dir, 'index.db'),
            configPath: join(dir, 'config.json'),
            writeLogPath: join(dir, 'writes.log'),
            rebuild: async () => null,
            pullSync: null,
            publishSend: null,
          });
          await until(() => logs.some((l) => l.includes('catch-up wrote 1 added')));
          controller.abort();
          const result = await run;
          expect(logs.some((l) => l.includes('and following 1 fediverse account(s)'))).toBe(true);
          expect(result.added).toBe(0);
          expect(result.accounts.map((a) => `${a.backend} ${a.added}`)).toStrictEqual(['fediverse 1']);
          expect(result.followed.length).toBe(1);
        } finally {
          controller.abort();
          rmSync(dir, { recursive: true, force: true });
        }
      });
    });
  });
};
