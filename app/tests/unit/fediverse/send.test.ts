import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  accountIdFor,
  addressedIn,
  countedLength,
  FEDIVERSE_SAFE_MESSAGE_CHARS as BACKEND_LIMIT,
  FediverseBackend,
  multipart,
  splitFiles,
  writeLogin,
} from '@curlew/fediverse';
import type { MessageSender, ReplyTarget } from '@curlew/protocol';
import { chatConversationId, recordSentChatMessage, syncChats } from '@curlew/store';

import { FEDIVERSE_SAFE_MESSAGE_CHARS, messagingCapabilities } from '../../../src/core/actions/messaging.ts';
import { quickReactionsOf } from '../../../src/window/conversation-model.ts';
import { freshDb } from '../store/fixtures.ts';
import { BEN, CORA, FakeServer, ME, SERVER, TOKEN } from './fake-server.ts';

/** Writing in the Fediverse (ADR 0029) against a server in memory. All data is synthetic. */

const ACCOUNT = accountIdFor(ME);
const GROUP = `${BEN},${CORA}`;
const DORA = '@dora@example.org';

interface Rig {
  server: FakeServer;
  backend: FediverseBackend;
  dir: string;
  file(name: string, bytes?: number): { path: string };
}

async function withSender(
  body: (sender: MessageSender, rig: Rig) => Promise<void>,
  addresses = [BEN, GROUP],
) {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-fediverse-send-'));
  const server = new FakeServer();
  try {
    writeLogin(dir, { handle: ME, domain: 'example.org', server: SERVER, accessToken: TOKEN, app: null });
    const backend = new FediverseBackend({ settings: {}, env: {}, secretsDir: dir }, { fetch: server.fetch });
    const file = (name: string, bytes = 10) => {
      writeFileSync(join(dir, name), new Uint8Array(bytes));
      return { path: join(dir, name) };
    };
    await body(await backend.openSender(ACCOUNT, { account: ACCOUNT, addresses }), {
      server,
      backend,
      dir,
      file,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '';
  } catch (err) {
    return (err as Error).message;
  }
}

const own = (remoteId: string): ReplyTarget => ({ remoteId, fromSelf: true });
const writes = (server: FakeServer) => server.requests.filter((r) => !r.startsWith('GET'));

export default async () => {
  await describe('fediverse sending: who gets it', async () => {
    await it('addresses the people of the chat and answers its newest message', async () => {
      await withSender(async (sender, { server }) => {
        server.post({ from: BEN, to: [ME], text: 'old', time: 1 });
        const last = server.post({ from: BEN, to: [ME], text: 'new', time: 2 });
        const sent = await sender.send({ to: BEN, text: 'hello' });
        expect(server.written).toStrictEqual([
          { status: `${BEN} hello`, visibility: 'direct', media_ids: [], in_reply_to_id: last },
        ]);
        expect(sent.chatRemoteId).toBe(BEN);
        expect(server.statuses.has(sent.id)).toBe(true);
      });
    });

    await it('starts a thread with somebody new, and writes to a group as one message', async () => {
      await withSender(async (sender, { server }) => {
        await sender.send({ to: GROUP, text: 'hello' });
        expect(server.written).toStrictEqual([
          { status: `${BEN} ${CORA} hello`, visibility: 'direct', media_ids: [] },
        ]);
      });
    });

    await it('asks the other server for a person it does not know yet, and refuses one nobody finds', async () => {
      const eve = '@eve@far.example';
      const nobody = '@nobody@far.example';
      await withSender(
        async (sender, { server }) => {
          server.remotes.set(eve, false);
          expect(await failure(sender.send({ to: eve, text: 'hello' }))).toBe('');
          expect(await failure(sender.send({ to: nobody, text: 'hello' }))).toContain(nobody);
          expect(server.written.length).toBe(1);
        },
        [eve, nobody],
      );
    });

    await it('refuses a text that would reach somebody outside the chat', async () => {
      await withSender(async (sender, { server }) => {
        for (const text of ['ask @dora', `ask ${CORA}.`, '(@Dora) knows', 'ask @eve@far.example']) {
          expect(await failure(sender.send({ to: BEN, text }))).toContain('not in this chat');
        }
        expect(writes(server).length).toBe(0);
        // Nobody here is called that, it is an address, or the person is in the chat anyway.
        for (const text of [
          'at @noon',
          'mail dora@example.org',
          'https://example.org/@dora',
          'you, @ben',
          'me, @anna',
        ]) {
          expect(await failure(sender.send({ to: BEN, text }))).toBe('');
        }
      });
    });

    await it('takes back a message the server addressed to other people', async () => {
      await withSender(async (sender, { server }) => {
        server.overrides.push([
          'POST /api/v1/statuses',
          () => Response.json(server.statuses.get(server.post({ from: ME, to: [], text: 'hello', time: 9 }))),
        ]);
        expect(await failure(sender.send({ to: BEN, text: 'hello' }))).toContain('deleted');
        expect(server.statuses.size).toBe(0);
      });
    });

    await it('writes only where the permit allows, and never a note to oneself', async () => {
      await withSender(
        async (sender, { server }) => {
          expect(await failure(sender.send({ to: DORA, text: 'hello' }))).toContain('not granted');
          expect(await failure(sender.send({ to: ME, text: 'hello' }))).toContain('note to yourself');
          expect(await failure(sender.send({ to: 'ben', text: 'hello' }))).toContain(
            'not a Fediverse address',
          );
          expect(server.requests.length).toBe(0);
        },
        [ME, 'ben'],
      );
    });

    await it('finds every name a server could take for an address', async () => {
      const names = (text: string) => addressedIn(text, 'example.org').map((a) => a.handle);
      expect(names('@ben, @cora@other.example. x@y.example https://a.example/@z #@dora')).toStrictEqual([
        BEN,
        CORA,
        DORA,
      ]);
    });
  });

  await describe('fediverse sending: once', async () => {
    await it('recognises a message that arrived although no answer came', async () => {
      await withSender(async (sender, { server }) => {
        server.post({ from: BEN, to: [ME], text: 'hi', time: 1 });
        server.drop = 'answer';
        const sent = await sender.send({ to: BEN, text: 'two\nlines' });
        expect(server.statuses.get(sent.id)?.account.acct).toBe('anna');
        expect(server.written.length).toBe(1);
      });
    });

    await it('says so when it cannot tell, and does not send again by itself', async () => {
      await withSender(async (sender, { server }) => {
        server.drop = 'request';
        expect(await failure(sender.send({ to: BEN, text: 'hello' }))).toContain('did not confirm');
        expect(server.written.length).toBe(1);
      });
    });

    await it('does not take an older message with the same words for the new one', async () => {
      await withSender(async (sender, { server }) => {
        await sender.send({ to: BEN, text: 'ok' });
        server.drop = 'request';
        expect(await failure(sender.send({ to: BEN, text: 'ok' }))).toContain('did not confirm');
      });
    });

    await it('replaces the copy shown while sending by the one the server lists', async () => {
      await withSender(async (sender, { server, backend }) => {
        const db = freshDb();
        try {
          server.post({ from: BEN, to: [ME], text: 'hi', time: 1 });
          await syncChats(db, backend);
          const sent = await sender.send({ to: BEN, text: 'hello' });
          const account = { id: ACCOUNT, identity: ME, provider: 'Fediverse' };
          recordSentChatMessage(db, {
            backend: 'fediverse',
            account,
            chatRemoteId: BEN,
            clientId: sent.id,
            text: 'hello',
            sentAt: sent.sentAt,
          });
          await syncChats(db, backend);
          const rows = db
            .prepare('SELECT body FROM conversation_messages WHERE conversation_id = ? ORDER BY remote_seq')
            .all(chatConversationId('fediverse', ACCOUNT, BEN)) as Array<{ body: string }>;
          expect(rows.map((r) => r.body)).toStrictEqual(['hi', 'hello']);
        } finally {
          db.close();
        }
      });
    });
  });

  await describe('fediverse sending: replies', async () => {
    await it('answers the chosen message, and refuses one that is gone', async () => {
      await withSender(async (sender, { server }) => {
        const first = server.post({ from: BEN, to: [ME], text: 'one', time: 1 });
        server.post({ from: BEN, to: [ME], text: 'two', time: 2 });
        await sender.send({ to: BEN, text: 'to one', replyTo: { remoteId: first } });
        expect(server.written[0].in_reply_to_id).toBe(first);
        expect(await failure(sender.send({ to: BEN, text: 'x', replyTo: { remoteId: 'gone' } }))).toContain(
          'no longer exists',
        );
      });
    });
  });

  await describe('fediverse sending: size and files', async () => {
    await it('counts a link and a remote name the way servers do', async () => {
      expect(countedLength(`${CORA} ab https://example.org/a/very/long/path/indeed`, 23)).toBe(5 + 4 + 23);
      expect(countedLength('👍👍', 23)).toBe(2);
    });

    await it('refuses a text the server would refuse, before anything is written', async () => {
      await withSender(async (sender, { server }) => {
        expect(await failure(sender.send({ to: BEN, text: 'x'.repeat(200) }))).toContain('200');
        expect(writes(server).length).toBe(0);
        // A server that names no limits gets Mastodon's.
        expect(BACKEND_LIMIT).toBe(500);
      });
    });

    await it('writes an upload byte for byte, and no name can break out of its header', async () => {
      const bytes = new Uint8Array([0, 255, 13, 10, 45]);
      const { body, type } = multipart({ bytes, filename: 'a"\r\nX: y.png', contentType: 'image/png' });
      const [, boundary] = type.split('boundary=');
      const text = Buffer.from(body).toString('latin1');
      expect(text).toBe(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a%22%0D%0AX: y.png"\r\n` +
          `Content-Type: image/png\r\n\r\n${Buffer.from(bytes).toString('latin1')}\r\n--${boundary}--\r\n`,
      );
    });

    await it('puts pictures together and everything else alone, in order', async () => {
      const of = (...types: string[]) => types.map((contentType) => ({ contentType }));
      const split = splitFiles(of('image/png', 'image/png', 'image/png', 'video/mp4', 'image/png'), 2);
      expect(split.map((group) => group.length)).toStrictEqual([2, 1, 1, 1]);
    });

    await it('sends more files than fit into one message as several, the text with the first', async () => {
      await withSender(async (sender, { server, file }) => {
        const attachments = [file('a.png'), file('b.png'), file('c.png')];
        const sent = await sender.send({ to: BEN, text: 'look', attachments });
        expect(server.written.map((w) => [w.status, (w.media_ids as string[]).length])).toStrictEqual([
          [`${BEN} look`, 2],
          [BEN, 1],
        ]);
        expect(server.written[1].in_reply_to_id).toBe(sent.id);
        expect(sent.attachments?.length).toBe(3);
        expect(sent.echoAttachments?.length).toBe(2);
      });
    });

    await it('sends every description with its own file, also into the next message', async () => {
      await withSender(async (sender, { server, file }) => {
        const attachments = [
          { ...file('a.png'), description: ' Möwe\r\nam Meer ' },
          file('b.png'),
          { ...file('c.png'), description: '👍'.repeat(20) },
        ];
        const long = [{ ...file('d.png'), description: 'x'.repeat(21) }];
        const refused = await failure(sender.send({ to: BEN, text: 'x', attachments: long }));
        expect([refused.includes('d.png'), refused.includes('20')]).toStrictEqual([true, true]);
        expect(writes(server).length).toBe(0);

        const sent = await sender.send({ to: BEN, text: '', attachments });
        expect([...server.media.values()].map((m) => m.description)).toStrictEqual([
          'Möwe\r\nam Meer',
          undefined,
          '👍'.repeat(20),
        ]);
        expect(sent.echoAttachments?.map((a) => a.description)).toStrictEqual(['Möwe\r\nam Meer', undefined]);
      });
    });

    await it('reports files that did not follow instead of failing after the first message', async () => {
      await withSender(async (sender, { server, file }) => {
        let uploads = 0;
        const video = { id: 'v1', type: 'video', url: `${SERVER}/media/v` };
        server.media.set('v1', video);
        server.overrides.push([
          'POST /api/v2/media',
          () => (++uploads > 1 ? new Response('', { status: 503 }) : Response.json(video)),
        ]);
        const sent = await sender.send({ to: BEN, text: '', attachments: [file('a.mp4'), file('b.mp4')] });
        expect(sent.warning ?? '').toContain('1 of 2');
        expect(sent.attachments?.length).toBe(1);
      });
    });

    await it('refuses a type or a size the server does not take', async () => {
      await withSender(async (sender, { server, file }) => {
        const send = (path: { path: string }) =>
          failure(sender.send({ to: BEN, text: 'x', attachments: [path] }));
        expect(await send(file('a.pdf'))).toContain('a.pdf');
        expect(await send(file('a.mp4', 1_000_001))).toContain('1 MB');
        expect(writes(server).length).toBe(0);
      });
    });
  });

  await describe('fediverse changing a message', async () => {
    await it('keeps people, files and the content warning of an edited message', async () => {
      await withSender(async (sender, { server, file }) => {
        const sent = await sender.send({ to: BEN, text: 'one', attachments: [file('a.png')] });
        server.statuses.get(sent.id)!.spoiler_text = 'Careful';
        await sender.edit!({ to: BEN, target: own(sent.id), text: 'Careful\n\ntwo' });
        expect(server.written[1]).toStrictEqual({
          status: `${BEN} two`,
          media_ids: ['m1'],
          spoiler_text: 'Careful',
          sensitive: true,
        });
        await sender.edit!({ to: BEN, target: own(sent.id), text: 'three' });
        expect(server.written[2]).toStrictEqual({
          status: `${BEN} three`,
          media_ids: ['m1'],
          spoiler_text: '',
        });
      });
    });

    await it('edits and deletes only own messages of this chat', async () => {
      await withSender(async (sender, { server }) => {
        const theirs = server.post({ from: BEN, to: [ME], text: 'theirs', time: 1 });
        const elsewhere = server.post({ from: ME, to: [BEN, CORA], text: 'group', time: 2 });
        const mine = server.post({ from: ME, to: [BEN], text: 'mine', time: 3 });
        for (const target of [{ remoteId: mine }, own(theirs), own(elsewhere), own('gone')]) {
          expect(await failure(sender.delete!({ to: BEN, target }))).not.toBe('');
          expect(await failure(sender.edit!({ to: BEN, target, text: 'x' }))).not.toBe('');
        }
        expect(await failure(sender.edit!({ to: BEN, target: own(mine), text: 'ask @dora' }))).toContain(
          DORA,
        );
        expect(writes(server).length).toBe(0);
        await sender.delete!({ to: BEN, target: own(mine) });
        expect(server.statuses.has(mine)).toBe(false);
      });
    });

    await it('knows one reaction, and offers no other', async () => {
      await withSender(async (sender, { server }) => {
        const id = server.post({ from: BEN, to: [ME], text: 'hi', time: 1 });
        await sender.react!({ to: BEN, target: { remoteId: id }, emoji: '❤' });
        expect(server.statuses.get(id)?.favourited).toBe(true);
        await sender.react!({ to: BEN, target: { remoteId: id }, emoji: null, previous: '❤️' });
        expect(server.statuses.get(id)?.favourited).toBe(false);
        expect(await failure(sender.react!({ to: BEN, target: { remoteId: id }, emoji: '👍' }))).toContain(
          '❤️',
        );
        expect(quickReactionsOf('fediverse')).toStrictEqual(['❤️']);
        expect(quickReactionsOf('matrix').length > 1).toBe(true);
      });
    });

    await it('marks read what was read, and nothing newer', async () => {
      await withSender(async (sender, { server }) => {
        const one = server.post({ from: BEN, to: [ME], text: 'one', time: 1 });
        const two = server.post({ from: BEN, to: [ME], text: 'two', time: 2 });
        const group = server.post({ from: BEN, to: [ME, CORA], text: 'group', time: 0 });
        await sender.readSync!({
          to: BEN,
          target: { remoteId: one },
          sentAt: server.statuses.get(one)!.created_at,
        });
        expect([one, two, group].map((id) => server.read.has(id))).toStrictEqual([true, false, false]);
      });
    });
  });

  await describe('fediverse in messaging_capabilities', async () => {
    await it('names the length every server takes', async () => {
      const all = messagingCapabilities('/nonexistent/curlew-config.json').protocols;
      expect(all.find((p) => p.protocol === 'fediverse')?.maxMessageChars).toBe(BACKEND_LIMIT);
      expect(FEDIVERSE_SAFE_MESSAGE_CHARS).toBe(BACKEND_LIMIT);
    });
  });
};
