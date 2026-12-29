import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  accountIdFor,
  chatIdOf,
  FediverseBackend,
  handleOf,
  handlesOf,
  htmlToText,
  nextPage,
  retryAfterMs,
  stripAddressing,
  writeLogin,
} from '@curlew/fediverse';
import { type ByteSink, isChatRateLimitedError, normalizeAddress } from '@curlew/protocol';
import { chatConversationId, syncChats } from '@curlew/store';

import { freshDb } from '../store/fixtures.ts';
import { at, BEN, CORA, FakeServer, ME, SERVER, TOKEN } from './fake-server.ts';

/** Reading the Fediverse (ADR 0029) against a server in memory. All data is synthetic. */

const ACCOUNT = accountIdFor(ME);
const GROUP = `${BEN},${CORA}`;

type Db = ReturnType<typeof freshDb>;

async function withAccount(
  body: (ctx: {
    server: FakeServer;
    backend: FediverseBackend;
    db: Db;
    sync: (options?: Parameters<typeof syncChats>[2]) => ReturnType<typeof syncChats>;
  }) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-fediverse-'));
  const server = new FakeServer();
  const db = freshDb();
  try {
    writeLogin(dir, { handle: ME, domain: 'example.org', server: SERVER, accessToken: TOKEN, app: null });
    const backend = new FediverseBackend({ settings: {}, env: {}, secretsDir: dir }, { fetch: server.fetch });
    await body({ server, backend, db, sync: (options) => syncChats(db, backend, options) });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const messagesOf = (db: Db, chat: string) =>
  (
    db
      .prepare(
        'SELECT body, from_self, seen, edited_at FROM conversation_messages WHERE conversation_id = ? ORDER BY remote_seq',
      )
      .all(chatConversationId('fediverse', ACCOUNT, chat)) as Array<Record<string, unknown>>
  ).map((r) => ({
    body: r.body,
    self: Number(r.from_self) === 1,
    seen: Number(r.seen) === 1,
    edited: r.edited_at !== null,
  }));

const bodies = (db: Db, chat: string) => messagesOf(db, chat).map((m) => m.body);

const hearts = (db: Db): string[] =>
  (
    db.prepare('SELECT reactor FROM message_reactions ORDER BY reactor').all() as Array<
      Record<string, unknown>
    >
  ).map((r) => String(r.reactor));

class MemorySink implements ByteSink {
  size = 0;
  write(chunk: Uint8Array): void {
    this.size += chunk.byteLength;
  }
  close(): void {}
}

async function failure(promise: Promise<unknown>): Promise<Error | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err as Error;
  }
}

export default async () => {
  await describe('fediverse handles', async () => {
    await it('reads an address however it is written, and nothing else', async () => {
      expect(normalizeAddress('fediverse', ' Ben@Example.org ')).toBe(BEN);
      expect(normalizeAddress('fediverse', 'acct:ben@example.org')).toBe(BEN);
      expect(normalizeAddress('fediverse', '@ben@localhost:18080')).toBe('@ben@localhost:18080');
      for (const bad of ['ben', '@ben', '@ben@a,@cora@b', 'https://example.org/@ben']) {
        expect(normalizeAddress('fediverse', bad)).toBeNull();
      }
      expect(handleOf('ben', 'example.org')).toBe(BEN);
      expect(handleOf('Cora@other.example', 'example.org')).toBe(CORA);
    });

    await it('names a chat after its people, in any order and without the account', async () => {
      expect(chatIdOf(ME, [CORA, ME, BEN, CORA])).toBe(GROUP);
      expect(chatIdOf(ME, [ME])).toBe(ME);
      expect(handlesOf(GROUP)).toStrictEqual([BEN, CORA]);
      expect(handlesOf('not a chat')).toBeNull();
    });
  });

  await describe('fediverse text', async () => {
    const who = (href: string): string | null => (href === 'https://example.org/@ben' ? BEN : null);

    await it('turns markup into lines and entities into characters', async () => {
      const text = (html: string): string => htmlToText(html, who, ME).text;
      expect(text('<p>one<br>two</p><p>three &lt;3 &amp; &#128512;</p>')).toBe('one\ntwo\n\nthree <3 & 😀');
      expect(text('<p>list</p>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>')).toBe('list\n• a\n• b');
      expect(text('<pre><code>a\n  b</code></pre>')).toBe('a\n  b');
      expect(text('<p>1 < 2 and &unknown;</p>')).toBe('1 < 2 and &unknown;');
      expect(text('<script>alert(1)</script>')).toBe('alert(1)');
    });

    await it('shows the address of a shortened link and keeps a hashtag', async () => {
      const link =
        '<a href="https://example.org/a/long/path?x=1&amp;y=2"><span class="invisible">https://</span><span class="ellipsis">example.org/a/lo</span></a>';
      expect(htmlToText(`<p>see ${link}</p>`, who, ME).text).toBe(
        'see https://example.org/a/long/path?x=1&y=2',
      );
      expect(htmlToText('<a href="https://example.org/tags/cats">#<span>cats</span></a>', who, ME).text).toBe(
        '#cats',
      );
    });

    await it('hides the people a message starts with, not one in mid-sentence', async () => {
      const ben = '<a href="https://example.org/@ben" class="mention">@<span>ben</span></a>';
      const strip = (html: string) => stripAddressing(htmlToText(html, who, ME), new Set([BEN]));
      expect(strip(`<p>${ben} hello</p>`)).toStrictEqual({ text: 'hello', mentions: undefined });
      expect(strip(`<p>${ben}: hello</p>`).text).toBe('hello');
      expect(strip(`<p>${ben} ask ${ben} again</p>`)).toStrictEqual({
        text: 'ask @ben again',
        mentions: [{ start: 4, end: 8, userId: BEN }],
      });
      expect(strip(`<p>hello ${ben}</p>`).text).toBe('hello @ben');
    });
  });

  await describe('fediverse requests', async () => {
    await it('follows only a next page of its own server', async () => {
      expect(nextPage(`<${SERVER}/x?max_id=1>; rel="next", <${SERVER}/x?min_id=9>; rel="prev"`, SERVER)).toBe(
        '/x?max_id=1',
      );
      expect(nextPage('<https://evil.example/x>; rel="next"', SERVER)).toBeNull();
      expect(nextPage(`<${SERVER}/x>; rel="prev"`, SERVER)).toBeNull();
      expect(nextPage(null, SERVER)).toBeNull();
    });

    await it('reads how long to wait in every form servers use', async () => {
      const now = Date.parse('2026-11-01T10:00:00Z');
      const wait = (headers: Record<string, string>): number => retryAfterMs(new Headers(headers), now);
      expect(wait({ 'retry-after': '7' })).toBe(7000);
      expect(wait({ 'x-ratelimit-reset': '2026-11-01T10:05:00.000Z' })).toBe(300_000);
      expect(wait({ 'x-ratelimit-reset': String(now / 1000 + 30) })).toBe(30_000);
      expect(wait({})).toBe(60_000);
    });

    await it('reports a revoked login and a rate limit as what they are, without the token', async () => {
      await withAccount(async ({ server, backend, sync }) => {
        server.overrides.push([
          '/api/v1/conversations',
          () => new Response('secret words', { status: 429, headers: { 'retry-after': '5' } }),
        ]);
        expect((await sync()).accounts[0].rateLimited?.retryAfterMs).toBe(5000);
        const limited = await failure((await backend.connect(ACCOUNT)).listChats());
        expect(isChatRateLimitedError(limited)).toBe(true);
        server.overrides[0] = ['/api/v1/conversations', () => new Response('secret words', { status: 401 })];
        const out = await failure((await backend.connect(ACCOUNT)).listChats());
        expect((out as { loggedOut?: boolean } | null)?.loggedOut).toBe(true);
        expect(/secret|token-anna/.test(String(out?.message))).toBe(false);
      });
    });

    await it('sends nothing but GET', async () => {
      await withAccount(async ({ server, sync }) => {
        server.post({ from: BEN, to: [ME], text: 'hi', time: 1 });
        await sync({ fullScan: true });
        expect(server.requests.length > 0).toBe(true);
        expect(server.requests.filter((r) => !r.startsWith('GET '))).toStrictEqual([]);
      });
    });
  });

  await describe('fediverse sync', async () => {
    await it('shows every chain with the same people as one chat', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const first = server.post({ from: BEN, to: [ME], text: 'one', time: 1 });
        server.post({ from: ME, to: [BEN], text: 'two', time: 2, replyTo: first });
        server.post({ from: BEN, to: [ME], text: 'three', time: 3 });
        const group = server.post({ from: BEN, to: [ME, CORA], text: 'for both', time: 4 });
        server.post({ from: CORA, to: [ME], text: 'only you', time: 5, replyTo: group });
        server.post({ from: BEN, to: [ME], text: 'in public', time: 6, visibility: 'public' });
        const result = await sync();
        expect(result.accounts[0].error).toBeNull();
        expect(result.accounts[0].chats).toBe(3);
        expect(bodies(db, BEN)).toStrictEqual(['one', 'two', 'three']);
        expect(messagesOf(db, BEN).map((m) => m.self)).toStrictEqual([false, true, false]);
        expect(bodies(db, GROUP)).toStrictEqual(['for both']);
        expect(bodies(db, CORA)).toStrictEqual(['only you']);
        const kinds = db.prepare('SELECT kind FROM conversations ORDER BY kind').all() as Array<{
          kind: string;
        }>;
        expect(kinds.map((r) => r.kind)).toStrictEqual(['direct', 'direct', 'group']);
      });
    });

    await it('finds a branch beside the newest reply', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const root = server.post({ from: BEN, to: [ME], text: 'root', time: 1 });
        server.post({ from: ME, to: [BEN], text: 'left', time: 2, replyTo: root });
        server.post({ from: ME, to: [BEN], text: 'right', time: 3, replyTo: root });
        await sync();
        expect(bodies(db, BEN)).toStrictEqual(['root', 'left', 'right']);
      });
    });

    await it('walks every page of conversations, and reads only chats with something new', async () => {
      await withAccount(async ({ server, db, sync }) => {
        server.page = 2;
        for (let i = 0; i < 5; i++) server.post({ from: BEN, to: [ME], text: `m${i}`, time: i });
        await sync();
        expect(bodies(db, BEN)).toStrictEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
        server.requests.length = 0;
        expect((await sync()).added).toBe(0);
        expect(server.requests.some((r) => r.endsWith('/context'))).toBe(false);
        server.post({ from: BEN, to: [ME], text: 'new', time: 9 });
        expect((await sync()).added).toBe(1);
        // One chain is new, so one is read.
        expect(server.requests.filter((r) => r.endsWith('/context')).length).toBe(1);
      });
    });

    await it('takes a window of the newest messages, and everything after it later', async () => {
      await withAccount(async ({ server, db, sync }) => {
        for (let i = 0; i < 6; i++) server.post({ from: BEN, to: [ME], text: `m${i}`, time: i });
        await sync({ historyDepth: 2 });
        expect(bodies(db, BEN)).toStrictEqual(['m4', 'm5']);
        for (let i = 6; i < 11; i++) server.post({ from: BEN, to: [ME], text: `m${i}`, time: i });
        await sync({ historyDepth: 2, pageSize: 2 });
        expect(bodies(db, BEN)).toStrictEqual(['m4', 'm5', 'm6', 'm7', 'm8', 'm9', 'm10']);
      });
    });

    await it('keeps a message another server delivered late, once, and as unread', async () => {
      await withAccount(async ({ server, db, sync }) => {
        server.post({ from: BEN, to: [ME], text: 'first', time: 1 });
        await sync();
        const answer = server.post({ from: ME, to: [BEN], text: 'answer', time: 100 });
        for (const id of server.statuses.keys()) server.read.add(id);
        await sync();
        // Written before the answer, arriving after it was synced.
        server.post({ from: BEN, to: [ME], text: 'late', time: 50 });
        expect((await sync()).added).toBe(1);
        expect(bodies(db, BEN)).toStrictEqual(['first', 'late', 'answer']);
        expect((await sync()).added).toBe(0);
        expect(messagesOf(db, BEN).find((m) => m.body === 'late')?.seen).toBe(false);
        expect(server.statuses.has(answer)).toBe(true);
      });
    });

    await it('applies an edit the server announced, and one it kept quiet about', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const one = server.post({ from: BEN, to: [ME], text: 'one', time: 1 });
        const two = server.post({ from: BEN, to: [ME], text: 'two', time: 2, replyTo: one });
        await sync();
        server.edit(one, 'one, corrected', true);
        await sync();
        expect(bodies(db, BEN)).toStrictEqual(['one, corrected', 'two']);
        server.edit(two, 'two, corrected');
        server.post({ from: BEN, to: [ME], text: 'three', time: 3, replyTo: two });
        await sync();
        expect(bodies(db, BEN)).toStrictEqual(['one, corrected', 'two, corrected', 'three']);
        expect(messagesOf(db, BEN).map((m) => m.edited)).toStrictEqual([true, true, false]);
      });
    });

    await it('finds a quiet edit of a newest message without anything new, and reports it once', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const two = server.post({ from: BEN, to: [ME], text: 'two', time: 2 });
        server.post({ from: BEN, to: [ME], text: 'three', time: 3 });
        await sync();
        const reported = () =>
          Number((db.prepare('SELECT COUNT(*) AS n FROM index_changes').get() as { n: number }).n);
        const before = reported();
        server.edit(two, 'two, corrected');
        server.requests.length = 0;
        await sync();
        expect(bodies(db, BEN)).toStrictEqual(['two, corrected', 'three']);
        expect(server.requests.some((request) => request.includes('/context'))).toBe(false);
        expect(reported()).toBe(before + 1);
        await sync();
        expect(reported()).toBe(before + 1);
      });
    });

    await it('shows favourites as hearts, and drops one that was taken back', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const mine = server.post({ from: ME, to: [BEN], text: 'mine', time: 1 });
        server.post({
          from: BEN,
          to: [ME],
          text: 'his',
          time: 2,
          extra: { favourited: true, favourites_count: 1 },
        });
        await sync();
        expect(hearts(db)).toStrictEqual(['']);
        server.post({ from: BEN, to: [ME], text: 'start of arrivals', time: 3 });
        await sync();
        const status = server.statuses.get(mine)!;
        status.favourites_count = 1;
        server.notify('favourite', BEN, status);
        await sync();
        expect(hearts(db)).toStrictEqual(['', BEN]);
        status.favourites_count = 0;
        server.post({ from: BEN, to: [ME], text: 'reply', time: 4, replyTo: mine });
        await sync();
        expect(hearts(db)).toStrictEqual(['']);
      });
    });

    await it('counts as new only what came after the chat was last read', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const unread = (): number => messagesOf(db, BEN).filter((m) => !m.seen).length;
        const a = server.post({ from: BEN, to: [ME], text: 'a', time: 1 });
        const b = server.post({ from: BEN, to: [ME], text: 'b', time: 2, replyTo: a });
        await sync();
        // How much of an unread chat is new is not said: only the newest message is certain.
        expect(unread()).toBe(1);
        server.read.add(b);
        await sync();
        expect(unread()).toBe(0);
        const c = server.post({ from: BEN, to: [ME], text: 'c', time: 3, replyTo: b });
        await sync();
        server.post({ from: BEN, to: [ME], text: 'd', time: 4, replyTo: c });
        await sync();
        expect(unread()).toBe(2);
      });
    });

    await it('shows messages the server holds back from people the account does not know', async () => {
      await withAccount(async ({ server, db, sync }) => {
        server.holds = true;
        server.limited.add('@dora@example.org');
        server.post({ from: BEN, to: [ME], text: 'hello', time: 1, held: true });
        server.post({ from: BEN, to: [ME], text: 'anybody there?', time: 2, held: true });
        server.post({ from: '@dora@example.org', to: [ME], text: 'buy this', time: 3, held: true });
        await sync();
        expect(messagesOf(db, BEN).map((m) => [m.body, m.seen])).toStrictEqual([
          ['hello', false],
          ['anybody there?', false],
        ]);
        expect(bodies(db, '@dora@example.org')).toStrictEqual([]);
        // The answer ends the holding back; what was held stays on the server's other list.
        server.post({ from: ME, to: [BEN], text: 'hi', time: 4 });
        await sync();
        server.post({ from: BEN, to: [ME], text: 'good', time: 5 });
        await sync();
        expect(messagesOf(db, BEN).map((m) => [m.body, m.seen])).toStrictEqual([
          ['hello', true],
          ['anybody there?', true],
          ['hi', true],
          ['good', false],
        ]);
      });
    });

    await it('keeps the name of somebody a held message only mentions', async () => {
      await withAccount(async ({ server, db, sync }) => {
        server.holds = true;
        server.post({ from: BEN, to: [ME], text: 'known', time: 1 });
        server.post({ from: CORA, to: [ME, BEN], text: 'both of you', time: 2, held: true });
        await sync();
        expect(bodies(db, GROUP)).toStrictEqual(['both of you']);
        const names = db.prepare('SELECT display_name FROM chat_peers ORDER BY peer_id').all() as Array<
          Record<string, unknown>
        >;
        expect(names.map((r) => r.display_name)).toStrictEqual(['Ben', 'Cora']);
      });
    });

    await it('removes a deleted message on a full scan, and nothing that is only cut off from its chain', async () => {
      await withAccount(async ({ server, db, sync }) => {
        const one = server.post({ from: BEN, to: [ME], text: 'one', time: 1 });
        const two = server.post({ from: BEN, to: [ME], text: 'two', time: 2, replyTo: one });
        server.post({ from: BEN, to: [ME], text: 'three', time: 3, replyTo: two });
        await sync();
        server.statuses.delete(two);
        await sync({ fullScan: true });
        expect(bodies(db, BEN)).toStrictEqual(['one', 'three']);
      });
    });

    await it('describes media, a content warning and a poll', async () => {
      await withAccount(async ({ server, db, sync }) => {
        server.post({
          from: BEN,
          to: [ME],
          text: 'look',
          time: 1,
          extra: {
            spoiler_text: 'Food &amp; drink',
            poll: { options: [{ title: 'yes' }, { title: 'no' }] },
            media_attachments: [
              {
                id: 'm1',
                type: 'image',
                url: `${SERVER}/media/cat.png`,
                preview_url: `${SERVER}/media/cat-small.png`,
                blurhash: 'LEHV6nWB2yk8pyo0adR*.7kCMdnj',
                description: 'A cat asleep on a keyboard\n',
                meta: { original: { width: 640, height: 480 } },
              },
              { id: 'm2', type: 'unknown', url: null, remote_url: null },
            ],
          },
        });
        await sync();
        expect(bodies(db, BEN)).toStrictEqual(['Food & drink\n\nlook\n• yes\n• no']);
        const rows = db
          .prepare('SELECT filename, kind, width, height, description FROM message_attachments')
          .all() as Array<Record<string, unknown>>;
        expect(
          rows.map((r) => [r.filename, r.kind, Number(r.width), Number(r.height), r.description]),
        ).toStrictEqual([['cat.png', 'image', 640, 480, 'A cat asleep on a keyboard']]);
      });
    });
  });

  await describe('fediverse files', async () => {
    const png = () => new Response(new Uint8Array(20), { headers: { 'content-type': 'image/png' } });
    const fetchFile = async (backend: FediverseBackend, url: string, maxBytes = 100) => {
      const sink = new MemorySink();
      const fetcher = await backend.openAttachments(ACCOUNT);
      const result = await fetcher.fetchAttachment(
        { backend: 'fediverse', accountId: ACCOUNT },
        { kind: 'image', handle: JSON.stringify({ url }) } as Parameters<typeof fetcher.fetchAttachment>[1],
        sink,
        { maxBytes },
      );
      return { ...result, written: sink.size };
    };

    await it('fetches a file without the access token, and stops at the limit', async () => {
      await withAccount(async ({ server, backend }) => {
        server.overrides.push(['/media/', png]);
        const url = `${SERVER}/media/cat.png`;
        expect(await fetchFile(backend, url)).toStrictEqual({ mimeType: 'image/png', size: 20, written: 20 });
        expect(server.tokens).toStrictEqual([[url, null]]);
        expect((await failure(fetchFile(backend, url, 10))) !== null).toBe(true);
      });
    });

    await it('never fetches from this network, not even through a redirect', async () => {
      await withAccount(async ({ server, backend }) => {
        expect((await failure(fetchFile(backend, 'https://192.168.1.1/x.png'))) !== null).toBe(true);
        expect((await failure(fetchFile(backend, 'http://files.example.com/x.png'))) !== null).toBe(true);
        expect(server.requests.length).toBe(0);
        server.overrides.push([
          '/media/',
          () => new Response(null, { status: 302, headers: { location: 'https://10.0.0.1/x' } }),
        ]);
        expect((await failure(fetchFile(backend, `${SERVER}/media/cat.png`))) !== null).toBe(true);
        expect(server.requests.length).toBe(1);
      });
    });

    await it('shows a person’s picture, and none for a stand-in or a group', async () => {
      await withAccount(async ({ server, backend }) => {
        server.overrides.push(['/media/', png]);
        const avatars = await backend.openAvatars(ACCOUNT);
        expect((await avatars.fetchAvatar(BEN, new MemorySink(), { maxBytes: 100 }))?.size).toBe(20);
        expect(await avatars.fetchAvatar(CORA, new MemorySink(), { maxBytes: 100 })).toBeNull();
        expect(await avatars.fetchAvatar(GROUP, new MemorySink(), { maxBytes: 100 })).toBeNull();
      });
    });
  });

  await describe('fediverse time', async () => {
    await it('uses the moment a status was written as its place in the chat', async () => {
      await withAccount(async ({ server, backend }) => {
        server.post({ from: BEN, to: [ME], text: 'x', time: 5 });
        const chats = await (await backend.connect(ACCOUNT)).listChats();
        expect(chats[0].lastSeq).toBe(at(5));
        expect(chats[0].members.map((m) => m.displayName)).toStrictEqual(['Ben']);
      });
    });
  });
};
