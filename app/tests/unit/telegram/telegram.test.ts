import { describe, expect, it } from '@gjsify/unit';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AccountPrompter, BackendContext, ChatBackend, ChatRateLimitedError } from '@curlew/protocol';
import { isChatBackend, isChatRateLimitedError, validateManifest } from '@curlew/protocol';
import {
  chatConversationId,
  getConversation,
  listConversations,
  rebuildConversations,
  SecretStore,
  syncChats,
} from '@curlew/store';
import type { ClientOptions, TgMessage } from '@curlew/telegram';
import {
  API_HASH_ENV,
  API_ID_ENV,
  asChatRateLimited,
  FLOOD_SLEEP_THRESHOLD_MS,
  identityOf,
  peerAddresses,
  credentialsFromEnv,
  embeddedCredentials,
  parseCredentials,
  pinLimitOf,
  PENDING_STALE_MS,
  refuseConfigCredentials,
  SecretStoreStorage,
  startIdleClockOnFirstCheck,
  sweepPendingSessions,
  TELEGRAM_MANIFEST,
  TelegramBackend,
  TelegramChatSession,
  telegramMiddlewares,
  toChatInfo,
  toChatMessage,
  toChatReactions,
} from '@curlew/telegram';
import { conversationsList, conversationsShow, openIndex } from '../../../src/core/actions/index.ts';
import { telegramFixture } from '../store/chat-fixtures.ts';
import { freshDb } from '../store/fixtures.ts';
import { fakeFactory, floodWaitError, group, ME, tgMessage, user } from './fake-client.ts';

/**
 * The Telegram backend without Telegram: mapping of mtcute's shapes, the chat session over a fake
 * client, the session storage on curlew's SQLite, the login flow and what it leaves on disk,
 * and a full sync through the backend into the conversation view. All data is synthetic.
 */

const HASH = '0123456789abcdef0123456789abcdef';
const CREDENTIAL_ENV = { [API_ID_ENV]: '12345', [API_HASH_ENV]: HASH };
const ANNA = user(1001, 'Anna Example', { username: 'Anna_Example', phoneNumber: '491510000000' });
const BEN = user(1002, 'Ben Example');
const BOT = user(1003, 'Helper Bot', { username: 'helper_bot', isBot: true });
const ORGA = group(-1004001, 'Sommerfest Orga');
const NEWS = group(-1005000, 'Example News', 'channel', 'example_news');

const EMBEDDED_HASH = 'abcdefabcdefabcdefabcdefabcdefab';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'curlew-telegram-'));
}

/** Credentials from the environment by default; `env: {}` makes the login ask for them. */
function context(dir: string, env: Record<string, string | undefined> = CREDENTIAL_ENV): BackendContext {
  return { settings: {}, env, secretsDir: join(dir, 'secrets', 'telegram') };
}

function prompter(answers: string[]): AccountPrompter & { asked: string[]; notes: string[] } {
  const queue = [...answers];
  const asked: string[] = [];
  const notes: string[] = [];
  return {
    asked,
    notes,
    async ask(label, options) {
      asked.push(`${label}${options?.secret ? ' (secret)' : ''}`);
      const next = queue.shift();
      if (next === undefined) throw new Error('no answer left');
      return next;
    },
    notify: (message) => notes.push(message),
  };
}

export default async () => {
  await describe('Telegram manifest', async () => {
    await it('is a valid server-archive chat manifest with truthful capabilities', async () => {
      expect(validateManifest(TELEGRAM_MANIFEST).length).toBe(0);
      expect(TELEGRAM_MANIFEST.syncModel).toBe('server-archive');
      expect(TELEGRAM_MANIFEST.capabilities.e2ee).toBe(false);
      expect(TELEGRAM_MANIFEST.capabilities.subject).toBe(false);
      expect(TELEGRAM_MANIFEST.capabilities.edits && !TELEGRAM_MANIFEST.capabilities.readReceipts).toBe(true);
      expect(TELEGRAM_MANIFEST.addressKinds.join(',')).toBe('telegram,phone');
      expect(TELEGRAM_MANIFEST.terms?.summary.includes('API credentials')).toBe(true);
      expect(TELEGRAM_MANIFEST.terms?.summary.includes('banned by Telegram')).toBe(true);
      // The window shows this text: it must not send anyone to a terminal.
      expect(TELEGRAM_MANIFEST.terms?.summary.includes('curlew accounts')).toBe(false);
    });
  });

  await describe('Telegram credentials', async () => {
    await it('validates a pair, never quoting a bad hash', async () => {
      expect(parseCredentials('777', HASH.toUpperCase()).apiHash).toBe(HASH);
      expect(() => parseCredentials('x', HASH)).toThrow(/api_id/);
      let message = '';
      try {
        parseCredentials(1, 'not-a-hash-secret-value');
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toMatch(/32 hexadecimal/);
      expect(message.includes('not-a-hash-secret-value')).toBe(false);
    });

    await it('takes the environment as a whole pair or not at all', async () => {
      expect(credentialsFromEnv({})).toBe(null);
      expect(credentialsFromEnv(CREDENTIAL_ENV)?.apiId).toBe(12345);
      expect(() => credentialsFromEnv({ [API_ID_ENV]: '1' })).toThrow(/both/);
    });

    await it('refuses credentials in the config file — it is backed up in the clear', async () => {
      expect(() => refuseConfigCredentials({ apiHash: HASH })).toThrow(/do not belong in the config/);
      expect(() => refuseConfigCredentials({ apiId: 1 })).toThrow(/do not belong in the config/);
      refuseConfigCredentials({ somethingElse: true });
    });
  });

  await describe('Telegram mapping', async () => {
    await it('gives a user their id, handle and international phone number', async () => {
      const addresses = peerAddresses(ANNA).map((a) => `${a.kind}:${a.value}`);
      expect(addresses).toEqualArray(['telegram:1001', 'telegram:anna_example', 'phone:+491510000000']);
      // A channel has no user id to address; its public handle is its address.
      expect(peerAddresses(NEWS).map((a) => a.value)).toEqualArray(['example_news']);
      expect(peerAddresses(ORGA).length).toBe(0);
    });

    await it('reads the dialog mute with its end, and says nothing for the account default', async () => {
      const base = { peer: ANNA, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 };
      expect(toChatInfo(base).mute === undefined).toBe(true);
      expect(toChatInfo({ ...base, isMuted: null }).mute === undefined).toBe(true);
      expect(toChatInfo({ ...base, isMuted: false }).mute?.muted).toBe(false);
      const forever = toChatInfo({
        ...base,
        isMuted: true,
        raw: { notifySettings: { muteUntil: 2147483647 } },
      });
      expect(forever.mute?.until).toBe(null);
      const timed = toChatInfo({
        ...base,
        isMuted: true,
        raw: { notifySettings: { muteUntil: 1796083200 } },
      });
      expect(timed.mute?.until).toBe('2026-12-01T00:00:00.000Z');
    });

    await it('reads the dialog pin, and the pin limit from the app config', async () => {
      const base = { peer: ANNA, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 };
      expect(toChatInfo(base).pin === undefined).toBe(true);
      expect(toChatInfo({ ...base, isPinned: true }).pin).toBe(true);
      expect(toChatInfo({ ...base, isPinned: false }).pin).toBe(false);
      const config = {
        _: 'jsonObject',
        value: [
          { _: 'jsonObjectValue', key: 'dialogs_pinned_limit_default', value: { _: 'jsonNumber', value: 5 } },
          {
            _: 'jsonObjectValue',
            key: 'dialogs_pinned_limit_premium',
            value: { _: 'jsonNumber', value: 10 },
          },
        ],
      };
      expect(pinLimitOf(config, false)).toBe(5);
      expect(pinLimitOf(config, true)).toBe(10);
      expect(pinLimitOf({ _: 'jsonObject', value: [] }, false) === null).toBe(true);
    });

    await it('maps dialogs to direct, group and broadcast chats with their read markers', async () => {
      const direct = toChatInfo({
        peer: ANNA,
        lastMessage: tgMessage(ANNA, 7, ANNA, 'x'),
        lastReadIngoing: 5,
        lastReadOutgoing: 6,
      });
      expect(direct.kind).toBe('direct');
      expect(direct.remoteId).toBe('1001');
      expect(direct.members[0].remoteId).toBe('1001');
      expect(direct.lastSeq).toBe(7);
      expect(direct.readInboxSeq).toBe(5);
      expect(direct.readOutboxSeq).toBe(6);
      expect(
        toChatInfo({ peer: ORGA, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 }).kind,
      ).toBe('group');
      expect(
        toChatInfo({ peer: NEWS, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 }).kind,
      ).toBe('broadcast');
      // Saved Messages is a chat with yourself: nobody else is in it.
      expect(
        toChatInfo({ peer: ME, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 }).members.length,
      ).toBe(0);
    });

    await it('says in words what a message without text or file is: a place, a contact, a poll', async () => {
      const said = (media: object) =>
        toChatMessage(tgMessage(ANNA, 9, ANNA, '', { media: media as { type: string } }));
      const point = { latitude: 52.5, longitude: 13.4 };
      expect(said({ type: 'location', ...point })?.text).toBe('📍 geo:52.5,13.4');
      expect(said({ type: 'location', ...point })?.hasAttachments).toBe(false);
      expect(said({ type: 'live_location', ...point })?.text).toBe('📍 geo:52.5,13.4');
      expect(said({ type: 'venue', title: 'Café', address: 'Main St 1', location: point })?.text).toBe(
        '📍 Café, Main St 1 (geo:52.5,13.4)',
      );
      const contact = { type: 'contact', firstName: 'Ben', lastName: '', phoneNumber: '+4930123456' };
      expect(said(contact)?.text).toBe('👤 Ben, +4930123456');
      expect(
        said({ type: 'poll', question: 'When?', answers: [{ text: 'Mon' }, { text: 'Tue' }] })?.text,
      ).toBe('📊 When?\n• Mon\n• Tue');
      const items = [
        { text: { text: 'Milk' }, isCompleted: true },
        { text: { text: 'Bread' }, isCompleted: false },
      ];
      expect(said({ type: 'todo', title: { text: 'Shopping' }, items })?.text).toBe(
        '📋 Shopping\n☑ Milk\n☐ Bread',
      );
      expect(said({ type: 'dice', emoji: '🎲', value: 4 })?.text).toBe('🎲 4');
      expect(said({ type: 'story' })?.text).toBe(null);
    });

    await it('maps messages: own, attachments, link previews, replies, topics, service notices', async () => {
      const mine = toChatMessage(tgMessage(ANNA, 3, 'me', 'hi'));
      expect(mine?.fromSelf).toBe(true);
      expect(mine?.sender).toBe(null);
      expect(mine?.remoteId).toBe('1001/3');
      // Saved Messages: Telegram does not mark them outgoing, but you are the sender.
      const saved = toChatMessage(tgMessage(ME, 7, 'me', 'note', { isOutgoing: false }));
      expect(saved?.fromSelf).toBe(true);
      expect(saved?.sender).toBe(null);
      expect(saved?.clientId).toBe('42/7');
      const photo = toChatMessage(tgMessage(ANNA, 4, ANNA, '', { media: { type: 'photo' } }));
      expect(photo?.hasAttachments).toBe(true);
      expect(photo?.text).toBe(null);
      const link = toChatMessage(tgMessage(ANNA, 5, ANNA, 'see', { media: { type: 'webpage' } }));
      expect(link?.hasAttachments).toBe(false);
      expect(link?.attachments === undefined).toBe(true);
      const topic = toChatMessage(
        tgMessage(ORGA, 20, BEN, 'im Thema', {
          replyToMessage: { id: 18, threadId: 15 },
          isTopicMessage: true,
          editDate: new Date('2026-08-01T12:00:00Z'),
        }),
      );
      expect(topic?.replyToRemoteId).toBe('-1004001/18');
      expect(topic?.threadRemoteId).toBe('-1004001/15');
      expect(topic?.editedAt).toBe('2026-08-01T12:00:00.000Z');
      expect(toChatMessage(tgMessage(ORGA, 21, BEN, '', { isService: true }))).toBe(null);
      const anonymous = toChatMessage(tgMessage(ORGA, 22, BEN, 'anon', { sender: { type: 'anonymous' } }));
      expect(anonymous?.sender).toBe(null);
      expect(anonymous?.fromSelf).toBe(false);
    });

    await it('turns reaction counts into placeholder reactors, the own one first, and skips custom and paid', async () => {
      const count = (emoji: unknown, n: number, order: number | null = null, isPaid = false) => ({
        emoji,
        count: n,
        order,
        isPaid,
      });
      const reactions = toChatReactions(
        tgMessage(ANNA, 8, ANNA, 'hi', {
          reactions: {
            reactions: [count('👍', 3, 1), count('❤️', 1), count(123n, 5), count('⭐', 2, null, true)],
          },
        }),
      );
      expect(reactions.map((r) => `${r.reactor}:${r.emoji}${r.replaceAll ? '!' : ''}`)).toStrictEqual([
        'null:👍!',
        'telegram:👍:1:👍',
        'telegram:👍:2:👍',
        'telegram:❤️:1:❤️',
      ]);
      expect(reactions[0].remoteId).toBe(`${ANNA.id}/8`);
      expect(toChatReactions(tgMessage(ANNA, 9, ANNA, 'none')).length).toBe(0);
    });

    await it('never lists a phone number as the account identity', async () => {
      expect(identityOf(ME)).toBe('@me_example');
      expect(identityOf(user(9, 'Nur Name'))).toBe('Nur Name');
    });
  });

  await describe('Telegram mtcute client', async () => {
    await it('sleeps short FLOOD_WAITs by handing mtcute a 60 s threshold', async () => {
      // #72 makes a FLOOD_WAIT stop the run. Telegram's usual wait (~26 s after ~29 getHistory
      // calls) is above mtcute's 10 s default but below 60 s, so it is slept out instead of
      // ending the run. The assertion is on the value HANDED to mtcute (`floodWaiter.maxWait`) —
      // a wrong option key would fail here rather than silently leave the 10 s default in place.
      expect(FLOOD_SLEEP_THRESHOLD_MS).toBe(60_000);
      let handed: { floodWaiter?: { maxWait?: number } } | undefined;
      telegramMiddlewares(FLOOD_SLEEP_THRESHOLD_MS, (options) => {
        handed = options;
        return [];
      });
      expect(handed?.floodWaiter?.maxWait).toBe(60_000);
    });
  });

  await describe('mtcute idle clock', async () => {
    const proto = () => {
      const check = {
        _session: { lastActivityTime: 0 },
        _checkTimeouts(now: number): boolean {
          // mtcute's own comparison, with its 135 s idle limit.
          return now - this._session.lastActivityTime > 135_000;
        },
      };
      return check;
    };

    await it('does not time out a fresh connection in an old process', async () => {
      const stock = proto();
      expect(stock._checkTimeouts(4_000_000)).toBe(true);
      const patched = proto();
      startIdleClockOnFirstCheck(patched);
      expect(patched._checkTimeouts(4_000_000)).toBe(false);
    });

    await it('still times out a connection that stays silent', async () => {
      const patched = proto();
      startIdleClockOnFirstCheck(patched);
      patched._checkTimeouts(4_000_000);
      expect(patched._checkTimeouts(4_000_000 + 136_000)).toBe(true);
    });

    await it('patches once', async () => {
      const patched = proto();
      startIdleClockOnFirstCheck(patched);
      const once = patched._checkTimeouts;
      startIdleClockOnFirstCheck(patched);
      expect(patched._checkTimeouts).toBe(once);
    });
  });

  await describe('TelegramChatSession', async () => {
    const history = new Map([
      [
        -1004001,
        [
          tgMessage(ORGA, 1, BEN, 'eins'),
          tgMessage(ORGA, 2, BEN, '', { isService: true }),
          tgMessage(ORGA, 3, ANNA, 'drei'),
          tgMessage(ORGA, 4, BEN, 'vier'),
        ],
      ],
    ]);

    await it('takes the newest window, oldest first, service notices out but counted in the cursor', async () => {
      const { create } = fakeFactory({ history });
      const client = create({
        credentials: { apiId: 1, apiHash: HASH },
        storage: new SecretStoreStorage(SecretStore.open(':memory:')),
      });
      const session = new TelegramChatSession(client);
      const page = await session.fetchHistory('-1004001', null, 3);
      expect(page.messages.map((m) => m.seq)).toEqualArray([3, 4]);
      expect(page.highestSeq).toBe(4);
      expect(page.exhausted).toBe(true);
    });

    const longChat = (count: number): Map<number, TgMessage[]> =>
      new Map([
        [ANNA.id, Array.from({ length: count }, (_, i) => tgMessage(ANNA, i + 1, ANNA, `m${i + 1}`))],
      ]);

    await it('takes a window larger than what Telegram returns per call, and does not claim the start', async () => {
      // Regression: Telegram returns at most 100 per `getHistory`, the default window is 200. The
      // short answer read as "nothing older exists", and `deletedBy` on a full scan then treated
      // everything below the newest 100 as deleted on the server — dropping messages that exist.
      const { create } = fakeFactory({ history: longChat(250) });
      const client = create({
        credentials: { apiId: 1, apiHash: HASH },
        storage: new SecretStoreStorage(SecretStore.open(':memory:')),
      });
      const page = await new TelegramChatSession(client).fetchHistory(String(ANNA.id), null, 200);
      expect(page.messages.length).toBe(200);
      expect(page.lowestSeq).toBe(51);
      expect(page.highestSeq).toBe(250);
      expect(page.reachedStart).toBe(false);
      expect(page.exhausted).toBe(true);
    });

    await it('claims the start of a chat only once Telegram has nothing older', async () => {
      const { create } = fakeFactory({ history: longChat(150) });
      const client = create({
        credentials: { apiId: 1, apiHash: HASH },
        storage: new SecretStoreStorage(SecretStore.open(':memory:')),
      });
      const page = await new TelegramChatSession(client).fetchHistory(String(ANNA.id), null, 200);
      expect(page.messages.length).toBe(150);
      expect(page.lowestSeq).toBe(1);
      expect(page.reachedStart).toBe(true);
    });

    await it('never reports a capped forward page as caught up', async () => {
      const { create } = fakeFactory({ history: longChat(250) });
      const client = create({
        credentials: { apiId: 1, apiHash: HASH },
        storage: new SecretStoreStorage(SecretStore.open(':memory:')),
      });
      const page = await new TelegramChatSession(client).fetchHistory(String(ANNA.id), 10, 150);
      expect(page.lowestSeq).toBe(11);
      expect(page.exhausted).toBe(false);
    });

    await it('asks for BOTH dialog folders, because mtcute leaves archived chats out by default', async () => {
      // Regression: `iterDialogs()` with no argument is mtcute's `archived: 'exclude'`, which asks
      // Telegram for the MAIN folder alone. An archived chat would then not be de-prioritised but
      // INVISIBLE — archiving a group would silently drop it from the index, with nothing to say
      // so. The fake serves the same list either way, so the assertion is on what was ASKED FOR.
      const { create } = fakeFactory({
        dialogs: [
          { peer: ANNA, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 },
          { peer: ORGA, lastMessage: null, lastReadIngoing: 0, lastReadOutgoing: 0 },
        ],
      });
      const client = create({
        credentials: { apiId: 1, apiHash: HASH },
        storage: new SecretStoreStorage(SecretStore.open(':memory:')),
      });
      const chats = await new TelegramChatSession(client).listChats();
      expect(chats.map((c) => c.remoteId)).toEqualArray(['1001', '-1004001']);
      expect(client.dialogsParams[0]?.archived).toBe('keep');
      expect(client.calls.includes('iterDialogs:keep')).toBe(true);
    });

    await it('walks forward strictly after the cursor, asking mtcute for the offset + 1', async () => {
      const { create } = fakeFactory({ history });
      const client = create({
        credentials: { apiId: 1, apiHash: HASH },
        storage: new SecretStoreStorage(SecretStore.open(':memory:')),
      });
      const session = new TelegramChatSession(client);
      const page = await session.fetchHistory('-1004001', 1, 2);
      // #2 is a service notice: not a message, but the cursor moves past it.
      expect(page.messages.map((m) => m.seq)).toEqualArray([3]);
      expect(page.highestSeq).toBe(3);
      expect(page.exhausted).toBe(false);
      expect(client.calls.includes('getHistory:-1004001:rev@2:2')).toBe(true);
      const rest = await session.fetchHistory('-1004001', 3, 2);
      expect(rest.messages.map((m) => m.seq)).toEqualArray([4]);
      expect(rest.exhausted).toBe(true);
    });

    await it('turns mtcute FLOOD_WAIT into ChatRateLimitedError for history, dialogs and probes', async () => {
      const creds = { apiId: 1, apiHash: HASH };
      const session = (script: Parameters<typeof fakeFactory>[0]) =>
        new TelegramChatSession(
          fakeFactory(script).create({
            credentials: creds,
            storage: new SecretStoreStorage(SecretStore.open(':memory:')),
          }),
        );
      const limit = async (run: () => Promise<unknown>): Promise<ChatRateLimitedError> => {
        try {
          await run();
        } catch (err) {
          expect(isChatRateLimitedError(err)).toBe(true);
          return err as ChatRateLimitedError;
        }
        throw new Error('expected a ChatRateLimitedError');
      };

      expect(
        (
          await limit(() =>
            session({ floodWait: { seconds: 7, on: 'history' } }).fetchHistory('1001', null, 5),
          )
        ).retryAfterMs,
      ).toBe(7_000);
      expect(
        (await limit(() => session({ floodWait: { seconds: 8, on: 'dialogs' } }).listChats())).retryAfterMs,
      ).toBe(8_000);
      expect(
        (
          await limit(() =>
            session({ floodWait: { seconds: 9, on: 'messages' } }).probeRetracted('1001', ['1001/1']),
          )
        ).retryAfterMs,
      ).toBe(9_000);

      // The object mtcute's `RpcError.fromTl` produces, a raw unnormalized text, and the negative:
      // anything that is not a FLOOD_WAIT is left alone.
      expect(asChatRateLimited(floodWaitError(30))?.retryAfterMs).toBe(30_000);
      expect(asChatRateLimited({ text: 'FLOOD_WAIT_45', seconds: 45 })?.retryAfterMs).toBe(45_000);
      expect(asChatRateLimited(new Error('AUTH_KEY_UNREGISTERED'))).toBe(null);
    });
  });

  await describe('Telegram session storage', async () => {
    await it('persists auth keys at once and everything else on save, as TEXT', async () => {
      const dir = tempDir();
      const path = join(dir, 's', 'telegram-1.db');
      try {
        const store = SecretStore.open(path);
        const storage = new SecretStoreStorage(store);
        await storage.driver.load();
        await storage.authKeys.set(2, new Uint8Array([0, 1, 254, 255]));
        // Written immediately — mtcute's contract for auth keys.
        const probe = SecretStore.open(path);
        expect(probe.load('mtcute.auth_keys').get('2')).toBe('AAH+/w==');
        probe.close();

        await storage.kv.set('self', new Uint8Array([7, 7]));
        await storage.peers.store({
          id: 1001,
          accessHash: '123456789',
          isMin: false,
          usernames: ['anna_example'],
          updated: 1,
          phone: '491510000000',
          complete: new Uint8Array([9, 8, 7]),
        });
        await storage.refMessages.store(1001, -1004001, 3);
        await storage.driver.save();
        store.close();
        expect((statSync(path).mode & 0o777).toString(8)).toBe('600');
        expect((statSync(join(dir, 's')).mode & 0o777).toString(8)).toBe('700');

        const reopened = new SecretStoreStorage(SecretStore.open(path));
        await reopened.driver.load();
        expect([...((await reopened.authKeys.get(2)) ?? [])]).toEqualArray([0, 1, 254, 255]);
        expect([...((await reopened.kv.get('self')) ?? [])]).toEqualArray([7, 7]);
        const anna = await reopened.peers.getByUsername('anna_example');
        expect(anna?.accessHash).toBe('123456789');
        expect([...(anna?.complete ?? [])]).toEqualArray([9, 8, 7]);
        expect((await reopened.peers.getByPhone('491510000000'))?.id).toBe(1001);
        expect((await reopened.refMessages.getByPeer(1001))?.join(',')).toBe('-1004001,3');

        // Deletions are persisted too.
        await reopened.authKeys.deleteAll();
        await reopened.kv.delete('self');
        await reopened.driver.save();
        const after = SecretStore.open(path);
        expect(after.load('mtcute.auth_keys').size).toBe(0);
        expect(after.load('mtcute.kv').size).toBe(0);
        after.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('writes nothing when nothing changed', async () => {
      const store = SecretStore.open(':memory:');
      let applied = 0;
      const apply = store.apply.bind(store);
      store.apply = (changes) => {
        applied += changes.length;
        apply(changes);
      };
      const storage = new SecretStoreStorage(store);
      await storage.driver.load();
      await storage.kv.set('a', new Uint8Array([1]));
      await storage.driver.save();
      expect(applied).toBe(1);
      await storage.driver.save();
      expect(applied).toBe(1);
      store.close();
    });

    await it('a failed write is retried by the next save, not marked as written', async () => {
      const store = SecretStore.open(':memory:');
      const apply = store.apply.bind(store);
      let failNext = true;
      store.apply = (changes) => {
        if (failNext) {
          failNext = false;
          throw new Error('disk full');
        }
        apply(changes);
      };
      const storage = new SecretStoreStorage(store);
      await storage.driver.load();
      await storage.kv.set('a', new Uint8Array([1]));
      let failed = false;
      try {
        storage.driver.save();
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      storage.driver.save();
      expect(store.load('mtcute.kv').get('a')).toBe('AQ==');
      store.close();
    });

    // mtcute's `asyncResettable` leaves `finished` FALSE when the wrapped promise rejects and
    // resets `_prepare` on every `disconnect()`, so a session is loaded again after a failed
    // connect. A `load()` that consumed its own "already loaded" flag before it read anything
    // would turn that retry into a silent no-op: the repositories stay EMPTY, mtcute reads the
    // empty DC set as a first run, negotiates a fresh auth key and overwrites the stored one —
    // a working session replaced by a new one, with no error anywhere.
    await it('a failed load does not consume the loaded state', async () => {
      const dir = tempDir();
      const path = join(dir, 's', 'telegram-1.db');
      try {
        const store = SecretStore.open(path);
        const storage = new SecretStoreStorage(store);
        const loadAll = store.loadAll.bind(store);
        let reads = 0;
        let failNext = true;
        store.loadAll = () => {
          reads++;
          if (failNext) {
            failNext = false;
            throw new Error('the session file is momentarily unreadable');
          }
          return loadAll();
        };
        store.apply([{ namespace: 'mtcute.kv', key: 'self', value: 'Bw==' }]);

        let threw = false;
        try {
          await storage.driver.load();
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);
        expect(reads).toBe(1);

        // mtcute retries, and the retry must actually READ THE FILE again. A second call that
        // returned early would report success on empty repositories — mtcute reads the empty DC
        // set as a first run, negotiates a fresh auth key and overwrites the stored one.
        await storage.driver.load();
        expect(reads).toBe(2);
        expect([...((await storage.kv.get('self')) ?? [])]).toEqualArray([7]);
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    // A row that cannot be decoded is skipped, not thrown on: one damaged peer row must not
    // make the whole account unusable, and re-authorizing is the honest outcome — the access
    // hash is gone, so that chat cannot be addressed any more, but the auth key survives and the
    // session still works. This mirrors how an undecodable temp auth key is already read as
    // "expired" (see `load()` above) rather than failing the connect.
    await it('skips a row it cannot decode instead of failing the whole session', async () => {
      const dir = tempDir();
      const path = join(dir, 's', 'telegram-1.db');
      try {
        const store = SecretStore.open(path);
        const goodPeer = JSON.stringify({
          accessHash: '123456789',
          isMin: false,
          usernames: ['anna_example'],
          updated: 1,
          complete: Buffer.from([9, 8, 7]).toString('base64'),
        });
        store.apply([
          { namespace: 'mtcute.peers', key: '1001', value: goodPeer },
          { namespace: 'mtcute.peers', key: '1002', value: '{not json' },
          { namespace: 'mtcute.ref_messages', key: '1001', value: 'also not json' },
          { namespace: 'mtcute.kv', key: 'self', value: 'Bw==' },
        ]);
        const storage = new SecretStoreStorage(store);

        await storage.driver.load();
        // The intact row is there, the damaged one is skipped, and the namespaces around them load.
        expect((await storage.peers.getByUsername('anna_example'))?.accessHash).toBe('123456789');
        expect(await storage.peers.getByUsername('nobody')).toBeNull();
        expect(await storage.refMessages.getByPeer(1001)).toBeNull();
        expect([...((await storage.kv.get('self')) ?? [])]).toEqualArray([7]);

        // And a save must not resurrect the skipped rows, nor delete the intact one.
        await storage.driver.save();
        const after = SecretStore.open(path);
        const peers = after.load('mtcute.peers');
        expect(peers.get('1001')).toBe(goodPeer);
        expect(peers.get('1002')).toBe('{not json');
        after.close();
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  await describe('Telegram in the frontends', async () => {
    await it('the conversation actions (CLI and MCP) list and show chats with no branching', async () => {
      const dir = tempDir();
      const dbPath = join(dir, 'index.db');
      const configPath = join(dir, 'config.json');
      try {
        const db = openIndex(dbPath);
        await syncChats(db, telegramFixture());
        rebuildConversations(db);
        db.close();
        const listed = conversationsList({ dbPath, configPath, peopleOnly: true });
        expect(listed.count).toBe(2);
        expect(listed.indexedAt !== null).toBe(true);
        const shown = await conversationsShow({
          id: listed.conversations[0].id,
          dbPath,
          configPath,
          includeBodies: true,
        });
        expect(
          shown.messages.every((m) => m.presentation === 'bubble' && typeof m.ref.remoteId === 'string'),
        ).toBe(true);
        expect(shown.messages.some((m) => typeof m.bodyText === 'string')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  await describe('TelegramBackend', async () => {
    await it('logs in: asks phone, code, password; keeps the session under the account id', async () => {
      const dir = tempDir();
      try {
        const factory = fakeFactory({});
        const backend = new TelegramBackend(context(dir), factory.create);
        const ask = prompter(['+49 170 0000000', '12345', 'correct horse']);
        const account = await backend.addAccount(ask);
        expect(account.id).toBe('telegram-42');
        expect(account.identity).toBe('@me_example');
        expect(ask.asked[2].endsWith('(secret)')).toBe(true);
        const files = readdirSync(context(dir).secretsDir);
        expect(files).toEqualArray(['telegram-42.db']);
        expect((statSync(join(context(dir).secretsDir, 'telegram-42.db')).mode & 0o777).toString(8)).toBe(
          '600',
        );
        const accounts = await backend.listAccounts();
        expect(accounts.map((a) => `${a.id} ${a.identity}`)).toEqualArray(['telegram-42 @me_example']);
        // The account list carries no phone number anywhere.
        expect(JSON.stringify(accounts).includes('4917')).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('warns once when the client has no live side — a follow that cannot wake is not silent', async () => {
      const dir = tempDir();
      try {
        const factory = fakeFactory({});
        // A factory that ignores `live`: the shape a client without an update stream has.
        const noLive = (options: ClientOptions) => {
          const { live: _live, ...rest } = options;
          return factory.create(rest);
        };
        const backend = new TelegramBackend(context(dir), noLive);
        await backend.addAccount(prompter(['+49 170 0000000', '12345', 'correct horse']));
        const lines: string[] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => lines.push(args.map(String).join(' '));
        try {
          await (await backend.connectLive('telegram-42')).close();
          await (await backend.connectLive('telegram-42')).close();
        } finally {
          console.warn = original;
        }
        // Once for the process, although the follow reconnects: the warning names no account.
        expect(lines.length).toBe(1);
        expect(lines[0]).toMatch(/live/i);
        expect(lines[0].includes('telegram-42')).toBe(false);
        // The session itself still reads; only the wake-up is missing.
        expect(factory.clients.length).toBe(3);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('asks for a new login only when Telegram ended the session', async () => {
      const dir = tempDir();
      try {
        const factory = fakeFactory({});
        await new TelegramBackend(context(dir), factory.create).addAccount(
          prompter(['+49 170 0000000', '12345', 'correct horse']),
        );
        const failing = async (cause: unknown): Promise<string> => {
          const backend = new TelegramBackend(context(dir), (options) => {
            const client = factory.create(options);
            client.connect = () => Promise.reject(cause);
            return client;
          });
          try {
            await backend.connect('telegram-42');
          } catch (err) {
            return (err as Error).message;
          }
          return '';
        };
        const offline = await failing(new Error('network is unreachable'));
        expect(offline.includes('network is unreachable')).toBe(true);
        expect(offline.includes('the login is kept')).toBe(true);
        expect(offline.includes('log in again')).toBe(false);
        const ended = await failing(
          Object.assign(new Error('session revoked'), { text: 'AUTH_KEY_UNREGISTERED' }),
        );
        expect(ended.includes('log in again')).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('leaves no file behind when the login fails', async () => {
      const dir = tempDir();
      try {
        const backend = new TelegramBackend(context(dir), fakeFactory({}).create);
        await expect(backend.addAccount(prompter(['+49 170 0000000', '12345', 'wrong']))).rejects.toThrow(
          /PASSWORD_HASH_INVALID/,
        );
        expect(readdirSync(context(dir).secretsDir).length).toBe(0);
        expect((await backend.listAccounts()).length).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('keeps an authorized session whose login rejects AFTER the sign-in', async () => {
      // The case a flag around the login promise gets wrong: mtcute records the user the moment
      // the server accepts the sign-in, and more runs after that. A throw there rejects `login()`
      // with a perfectly good session on disk — deciding on "did login() resolve?" would delete it
      // and cost the user another phone code.
      const dir = tempDir();
      const secrets = context(dir).secretsDir;
      try {
        const backend = new TelegramBackend(
          context(dir),
          fakeFactory({ failAfterSignIn: 'update manager failed' }).create,
        );
        await expect(
          backend.addAccount(prompter(['+49 170 0000000', '12345', 'correct horse'])),
        ).rejects.toThrow(/Telegram HAD authorized this session/);
        const left = readdirSync(secrets).filter((f) => f.endsWith('.pending.db'));
        expect(left.length).toBe(1);
        const store = SecretStore.open(join(secrets, left[0]));
        expect(store.load('mtcute.auth_keys').get('2')).toBe('AQIDBPr7');
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('keeps the authorized session when only the rename fails — the key is the only copy', async () => {
      // The rename can fail on a full disk, a read-only mount, or a path of the wrong kind left
      // behind by an earlier crash — always AFTER Telegram authorized us. The pending file then
      // holds the one and only auth key, so deleting it would throw away a login the user just
      // completed, and redoing it costs a phone code. It survives, and the error names it.
      //
      // A DIRECTORY at the target path is the one failure reproducible without a seam: rename(2)
      // onto a directory is EISDIR, so the move fails while everything before it succeeded.
      const dir = tempDir();
      const secrets = context(dir).secretsDir;
      try {
        const backend = new TelegramBackend(context(dir), fakeFactory({ loginAs: ME }).create);
        await backend.addAccount(prompter(['+49 170 0000000', '12345', 'correct horse']));
        // Now redo it with the target blocked; `ME.id` is 42, so this is where the rename lands.
        rmSync(join(secrets, 'telegram-42.db'), { force: true });
        mkdirSync(join(secrets, 'telegram-42.db'));
        await expect(
          backend.addAccount(prompter(['+49 170 0000000', '12345', 'correct horse'])),
        ).rejects.toThrow(/Telegram HAD authorized this session/);
        // Still there, still holding the key. Its name is not an account id, so it is not listed
        // as an account either (the sweep test above covers that).
        const left = readdirSync(secrets).filter((f) => f.endsWith('.pending.db'));
        expect(left.length).toBe(1);
        const store = SecretStore.open(join(secrets, left[0]));
        expect(store.load('mtcute.auth_keys').get('2')).toBe('AQIDBPr7');
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('refuses a config holding the api_hash, before asking anything', async () => {
      const dir = tempDir();
      try {
        const backend = new TelegramBackend(
          { ...context(dir), settings: { apiHash: HASH } },
          fakeFactory({}).create,
        );
        const ask = prompter([]);
        await expect(backend.addAccount(ask)).rejects.toThrow(/do not belong in the config/);
        expect(ask.asked.length).toBe(0);
        expect(existsSync(context(dir).secretsDir)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('without the environment, asks for api_id/api_hash first and keeps them in the session', async () => {
      const dir = tempDir();
      try {
        const noEnv = context(dir, {});
        const factory = fakeFactory({ dialogs: [] });
        const ask = prompter(['12345', HASH, '+49 170 0000000', '12345', 'correct horse']);
        await new TelegramBackend(noEnv, factory.create, null).addAccount(ask);
        expect(ask.asked[0]).toMatch(/api_id/);
        expect(ask.asked[1]).toMatch(/api_hash.*\(secret\)$/);
        expect(factory.clients[0].credentials.apiId).toBe(12345);
        // Stored in the 0600 session file, not the config; `sync` needs no environment.
        const store = SecretStore.open(join(noEnv.secretsDir, 'telegram-42.db'));
        expect(store.get('curlew.api', 'apiHash')).toBe(HASH);
        store.close();
        const session = await new TelegramBackend(noEnv, factory.create).connect('telegram-42');
        expect(factory.clients[1].credentials.apiHash).toBe(HASH);
        await session.close();
        // The environment still wins over what is stored.
        const other = { [API_ID_ENV]: '999', [API_HASH_ENV]: 'ffffffffffffffffffffffffffffffff' };
        await (await new TelegramBackend(context(dir, other), factory.create).connect('telegram-42')).close();
        expect(factory.clients[2].credentials.apiId).toBe(999);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('an embedded pair needs no api_id question, is recorded as embedded, and loses to the environment', async () => {
      const dir = tempDir();
      try {
        const noEnv = context(dir, {});
        const embedded = parseCredentials('777', EMBEDDED_HASH);
        const factory = fakeFactory({ dialogs: [] });
        const ask = prompter(['+49 170 0000000', '12345', 'correct horse']);
        await new TelegramBackend(noEnv, factory.create, embedded).addAccount(ask);
        expect(ask.asked[0]).toMatch(/Phone/);
        expect(factory.clients[0].credentials.apiId).toBe(777);
        const store = SecretStore.open(join(noEnv.secretsDir, 'telegram-42.db'));
        expect(store.get('curlew.api', 'source')).toBe('embedded');
        expect(store.get('curlew.api', 'apiHash')).toBe(EMBEDDED_HASH);
        store.close();
        await (await new TelegramBackend(noEnv, factory.create, embedded).connect('telegram-42')).close();
        expect(factory.clients[1].credentials.apiId).toBe(777);
        // env > stored, even for an embedded session.
        await (
          await new TelegramBackend(context(dir), factory.create, embedded).connect('telegram-42')
        ).close();
        expect(factory.clients[2].credentials.apiId).toBe(12345);
        // Environment at login time beats the embedded pair and counts as the user's own.
        const withEnv = prompter(['+49 170 0000000', '12345', 'correct horse']);
        await new TelegramBackend(context(dir), factory.create, embedded).addAccount(withEnv);
        expect(factory.clients[3].credentials.apiId).toBe(12345);
        const again = SecretStore.open(join(noEnv.secretsDir, 'telegram-42.db'));
        expect(again.get('curlew.api', 'source')).toBe('own');
        again.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('logs in by QR code when the user picks it, with no phone question', async () => {
      const dir = tempDir();
      try {
        const noEnv = context(dir, {});
        const factory = fakeFactory({ dialogs: [] });
        const ask = prompter(['correct horse']);
        const offered: string[][] = [];
        const qrs: string[] = [];
        const choosing = Object.assign(ask, {
          choose: async (_label: string, options: readonly { id: string }[]) => {
            offered.push(options.map((option) => option.id));
            return 'qr';
          },
          showQr: (data: string) => void qrs.push(data),
        });
        await new TelegramBackend(noEnv, factory.create, parseCredentials('777', EMBEDDED_HASH)).addAccount(
          choosing,
        );
        expect(offered[0].join(',')).toBe('phone,qr,own-credentials');
        expect(factory.clients[0].calls.includes('login:qr')).toBe(true);
        expect(qrs[0]).toBe('tg://login?token=AAAA');
        expect(ask.asked.some((label) => /Phone/.test(label))).toBe(false);
        const store = SecretStore.open(join(noEnv.secretsDir, 'telegram-42.db'));
        expect(store.get('curlew.api', 'source')).toBe('embedded');
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('picking own credentials asks for the pair, then for the method again', async () => {
      const dir = tempDir();
      try {
        const noEnv = context(dir, {});
        const factory = fakeFactory({ dialogs: [] });
        const ask = prompter(['12345', HASH, '+49 170 0000000', '12345', 'correct horse']);
        const offered: string[][] = [];
        const choosing = Object.assign(ask, {
          choose: async (_label: string, options: readonly { id: string }[]) => {
            offered.push(options.map((option) => option.id));
            return offered.length === 1 ? 'own-credentials' : 'phone';
          },
        });
        await new TelegramBackend(noEnv, factory.create, parseCredentials('777', EMBEDDED_HASH)).addAccount(
          choosing,
        );
        expect(offered.length).toBe(2);
        expect(offered[1].join(',')).toBe('phone,qr');
        expect(ask.asked[0]).toMatch(/api_id/);
        expect(factory.clients[0].credentials.apiId).toBe(12345);
        const store = SecretStore.open(join(noEnv.secretsDir, 'telegram-42.db'));
        expect(store.get('curlew.api', 'source')).toBe('own');
        store.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('--own-credentials asks for a pair even when one is embedded', async () => {
      const dir = tempDir();
      try {
        const noEnv = context(dir, {});
        const factory = fakeFactory({ dialogs: [] });
        const ask = prompter(['12345', HASH, '+49 170 0000000', '12345', 'correct horse']);
        const backend = new TelegramBackend(noEnv, factory.create, parseCredentials('777', EMBEDDED_HASH));
        await backend.addAccount(ask, { ownCredentials: true });
        expect(ask.asked[0]).toMatch(/api_id/);
        expect(factory.clients[0].credentials.apiId).toBe(12345);
        const store = SecretStore.open(join(noEnv.secretsDir, 'telegram-42.db'));
        expect(store.get('curlew.api', 'source')).toBe('own');
        store.close();
        // An own pair stays in use after the build embeds another one.
        await (
          await new TelegramBackend(noEnv, factory.create, parseCredentials('888', HASH)).connect(
            'telegram-42',
          )
        ).close();
        expect(factory.clients[1].credentials.apiId).toBe(12345);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('refuses, without showing a value, to move an embedded session to a different pair', async () => {
      const dir = tempDir();
      try {
        const noEnv = context(dir, {});
        const factory = fakeFactory({ dialogs: [] });
        const ask = prompter(['+49 170 0000000', '12345', 'correct horse']);
        await new TelegramBackend(noEnv, factory.create, parseCredentials('777', EMBEDDED_HASH)).addAccount(
          ask,
        );
        for (const other of [parseCredentials('888', EMBEDDED_HASH), parseCredentials('777', HASH), null]) {
          let message = '';
          try {
            await new TelegramBackend(noEnv, factory.create, other).connect('telegram-42');
          } catch (err) {
            message = err instanceof Error ? err.message : String(err);
          }
          expect(message).toMatch(/embedded in the build that made it/);
          expect(message.includes(EMBEDDED_HASH)).toBe(false);
          expect(message.includes('777')).toBe(false);
        }
        expect(factory.clients.length).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it("reads the embedded pair from the build constant, curlew's own app by default", async () => {
      expect(embeddedCredentials()?.apiId).toBe(355849);
      expect(embeddedCredentials('')).toBe(null);
      expect(embeddedCredentials(`777:${EMBEDDED_HASH}`)?.apiId).toBe(777);
      expect(() => embeddedCredentials('777:nothex')).toThrow(/32 hexadecimal/);
    });

    await it('sweeps a stale pending login (it may hold a live key), keeps a fresh one, lists neither', async () => {
      const dir = tempDir();
      try {
        const secrets = context(dir).secretsDir;
        mkdirSync(secrets, { recursive: true });
        const stale = join(secrets, 'login-1000-1.pending.db');
        const fresh = join(secrets, 'login-2000-2.pending.db');
        writeFileSync(stale, '');
        writeFileSync(fresh, '');
        const old = (Date.now() - PENDING_STALE_MS - 60_000) / 1000;
        utimesSync(stale, old, old);
        const backend = new TelegramBackend(context(dir), fakeFactory({}).create);
        expect((await backend.listAccounts()).length).toBe(0);
        expect(existsSync(stale)).toBe(false);
        expect(existsSync(fresh)).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('keeps a stale pending login that is SIGNED IN, drops the unsigned one and an orphan journal', async () => {
      const dir = tempDir();
      try {
        const secrets = context(dir).secretsDir;
        mkdirSync(secrets, { recursive: true });
        // (a) signed in: the only copy of a working session, however old it gets.
        const signedIn = join(secrets, 'login-1000-1.pending.db');
        const signInStore = SecretStore.open(signedIn);
        signInStore.apply([{ namespace: 'mtcute.kv', key: 'current_user', value: 'AQIDBPr7' }]);
        signInStore.close();
        // (b) NOT signed in: an auth key alone is proof of nothing (it exists from the connect).
        const unsigned = join(secrets, 'login-2000-2.pending.db');
        const unsignedStore = SecretStore.open(unsigned);
        unsignedStore.apply([{ namespace: 'mtcute.auth_keys', key: '2', value: 'AQIDBPr7' }]);
        unsignedStore.close();
        // (c) a journal whose database is already gone.
        const orphan = join(secrets, 'login-3000-3.pending.db-journal');
        writeFileSync(orphan, '');
        const old = (Date.now() - PENDING_STALE_MS - 60_000) / 1000;
        for (const path of [signedIn, unsigned, orphan]) utimesSync(path, old, old);

        sweepPendingSessions(secrets);
        expect(existsSync(signedIn)).toBe(true);
        expect(existsSync(unsigned)).toBe(false);
        expect(existsSync(orphan)).toBe(false);
        expect((await new TelegramBackend(context(dir), fakeFactory({}).create).listAccounts()).length).toBe(
          0,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('turns a revoked session into one clear re-login message', async () => {
      const dir = tempDir();
      try {
        await new TelegramBackend(context(dir), fakeFactory({}).create).addAccount(
          prompter(['+49 170 0000000', '12345', 'correct horse']),
        );
        const revoked = fakeFactory({ unauthorized: true });
        const backend = new TelegramBackend(context(dir), revoked.create);
        await expect(backend.connect('telegram-42')).rejects.toThrow(/accounts add telegram/);
        expect(revoked.clients[0].destroyed).toBe(1);
        await expect(backend.connect('telegram-7')).rejects.toThrow(/no Telegram session/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('syncs through the port into conversations — no Telegram-specific reads', async () => {
      const dir = tempDir();
      const db = freshDb();
      try {
        await new TelegramBackend(context(dir), fakeFactory({}).create).addAccount(
          prompter(['+49 170 0000000', '12345', 'correct horse']),
        );
        const script = {
          dialogs: [
            {
              peer: ORGA,
              lastMessage: tgMessage(ORGA, 12, ANNA, 'x'),
              lastReadIngoing: 12,
              lastReadOutgoing: 0,
            },
            {
              peer: ANNA,
              lastMessage: tgMessage(ANNA, 3, ANNA, 'x'),
              lastReadIngoing: 2,
              lastReadOutgoing: 2,
            },
            {
              peer: NEWS,
              lastMessage: tgMessage(NEWS, 500, NEWS, 'x'),
              lastReadIngoing: 0,
              lastReadOutgoing: 0,
            },
          ],
          history: new Map([
            [
              ANNA.id,
              [
                tgMessage(ANNA, 1, ANNA, 'Kommst du am Samstag?'),
                tgMessage(ANNA, 2, 'me', 'Ja, gerne'),
                tgMessage(ANNA, 3, ANNA, 'Super', { media: { type: 'photo' } }),
              ],
            ],
            [
              ORGA.id,
              [
                tgMessage(ORGA, 10, BEN, 'Wer bringt Salat?'),
                tgMessage(ORGA, 11, BOT, 'Umfrage'),
                tgMessage(ORGA, 12, ANNA, 'Ich'),
              ],
            ],
            [NEWS.id, [tgMessage(NEWS, 500, NEWS, 'Neue Ausgabe')]],
          ]),
        };
        const factory = fakeFactory(script);
        const backend: ChatBackend = new TelegramBackend(context(dir), factory.create);
        expect(isChatBackend(backend)).toBe(true);
        const result = await syncChats(db, backend);
        expect(result.added).toBe(7);
        // Asserted HERE and not only in the session unit test: this is the path that goes through
        // `withStoreClose`, and a forwarder that dropped the argument would leave the unit test
        // green while production silently stopped asking for the archive folder.
        expect(factory.clients.at(-1)?.dialogsParams[0]?.archived).toBe('keep');
        rebuildConversations(db, {
          contacts: [{ uid: 'c-anna', name: 'Anna E.', org: null, emails: [], phones: ['+49 151 0000000'] }],
        });
        const all = listConversations(db);
        expect(all.length).toBe(3);
        expect(all.every((c) => c.backend === 'telegram' && c.accountId === 'telegram-42')).toBe(true);
        const direct = getConversation(db, chatConversationId('telegram', 'telegram-42', '1001'));
        expect(direct?.conversation.participants[0].contactUid).toBe('c-anna');
        expect(direct?.conversation.unreadCount).toBe(1);
        expect(direct?.messages.map((m) => m.presentation).join(',')).toBe('bubble,bubble,bubble');
        const people = listConversations(db, { peopleOnly: true });
        expect(people.some((c) => c.title === 'Example News')).toBe(false);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    /**
     * `capabilities.edits` is a promise a frontend may act on, so it is asserted HERE, against the
     * path that has to make it true — not as a bare field check next to the other manifest
     * assertions. Nothing reads `capabilities` today, which is exactly why a wrong value would
     * go unnoticed: the manifest is the only place that states it, and this is the only place
     * that can catch it being a lie.
     *
     * Telegram has no `ChatHistoryPage.edits` and no `revisions()`: mtcute's `getHistory` returns
     * each message's CURRENT text, so an edit only reaches the index when the window is re-read.
     * That makes the claim conditional on `--full-scan` — asserted here, so nobody "simplifies"
     * the full-scan rewrite and leaves a manifest that promises edits it no longer delivers.
     */
    await it('delivers an edited message — the promise `capabilities.edits` makes', async () => {
      const dir = tempDir();
      const db = freshDb();
      try {
        await new TelegramBackend(context(dir), fakeFactory({}).create).addAccount(
          prompter(['+49 170 0000000', '12345', 'correct horse']),
        );
        const history = new Map([
          [
            ANNA.id,
            [
              tgMessage(ANNA, 1, ANNA, 'Kommst du am Samstag?'),
              tgMessage(ANNA, 2, 'me', 'Ja, gerne'),
              tgMessage(ANNA, 3, ANNA, 'Super', { media: { type: 'photo' } }),
            ],
          ],
        ]);
        const dialogs = [
          {
            peer: ANNA,
            lastMessage: tgMessage(ANNA, 3, ANNA, 'Super'),
            lastReadIngoing: 2,
            lastReadOutgoing: 2,
          },
        ];
        const factory = fakeFactory({ dialogs, history });
        const backend: ChatBackend = new TelegramBackend(context(dir), factory.create);
        const direct = chatConversationId('telegram', 'telegram-42', '1001');

        await syncChats(db, backend);
        expect(getConversation(db, direct, { includeBodies: true })?.messages[0]?.bodyText).toBe(
          'Kommst du am Samstag?',
        );

        // Anna edits her first message. The id and the date are unchanged — only the text and
        // `editDate` — so a forward walk (which asks for `seq > afterSeq`) can never see it.
        const edited = history.get(ANNA.id);
        if (!edited) throw new Error('fixture history missing');
        edited[0] = {
          ...edited[0],
          text: 'Kommst du am Sonntag?',
          editDate: new Date(Date.UTC(2026, 7, 1, 11, 0, 0)),
        };

        // Without a full scan the stored text stays: the message is not new, so nothing re-reads it.
        await syncChats(db, backend);
        expect(getConversation(db, direct, { includeBodies: true })?.messages[0]?.bodyText).toBe(
          'Kommst du am Samstag?',
        );

        await syncChats(db, backend, { fullScan: true });
        const first = getConversation(db, direct, { includeBodies: true })?.messages[0];
        expect(first?.bodyText).toBe('Kommst du am Sonntag?');
        expect(first?.editedAt).toBe('2026-08-01T11:00:00.000Z');
        // The edit replaces the row, it does not add a second copy of the message.
        expect(getConversation(db, direct)?.messages.length).toBe(3);

        // And the claim the manifest makes is the one that was just proved.
        expect(TELEGRAM_MANIFEST.capabilities.edits).toBe(true);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });

    /**
     * The deletion counterpart of the edits test above, and for the same reason: the mechanism is
     * only real if it is proved through the backend, against mtcute's actual semantics.
     *
     * `deletedBy` can only judge the window a full scan re-read. Below it the session asks
     * Telegram about the stored ids themselves (`getMessages`, ADR 0004), which answers with one
     * slot per asked id and `null` where the message is gone — the one answer that is positive
     * proof rather than an absence.
     */
    await it('removes a message deleted BELOW the re-read window', async () => {
      const dir = tempDir();
      const db = freshDb();
      try {
        await new TelegramBackend(context(dir), fakeFactory({}).create).addAccount(
          prompter(['+49 170 0000000', '12345', 'correct horse']),
        );
        const messages = Array.from({ length: 15 }, (_, i) =>
          tgMessage(ANNA, i + 1, i % 2 === 0 ? ANNA : 'me', `m${i + 1}`),
        );
        const history = new Map([[ANNA.id, messages]]);
        const dialogs = [
          { peer: ANNA, lastMessage: messages[14], lastReadIngoing: 15, lastReadOutgoing: 15 },
        ];
        const factory = fakeFactory({ dialogs, history });
        const backend: ChatBackend = new TelegramBackend(context(dir), factory.create);
        const direct = chatConversationId('telegram', 'telegram-42', '1001');

        await syncChats(db, backend, { historyDepth: 15 });
        expect(getConversation(db, direct)?.messages.length).toBe(15);

        // Deleted on the phone: #2, far below the newest five a scan re-reads.
        history.set(
          ANNA.id,
          messages.filter((m) => m.id !== 2),
        );

        // The window alone cannot see it — it covers #11 and up, and `deletedBy` says nothing
        // about anything below its lowest id.
        await syncChats(db, backend, { historyDepth: 5, fullScan: true, probeDepth: 0 });
        expect(getConversation(db, direct)?.messages.length).toBe(15);

        // With the probe it goes: Telegram reports an empty slot at #2 and nothing else.
        const scan = await syncChats(db, backend, { historyDepth: 5, fullScan: true, probeDepth: 10 });
        expect(scan.removed).toBe(1);
        const left = getConversation(db, direct)?.messages ?? [];
        expect(left.length).toBe(14);
        expect(left.some((m) => m.ref.remoteId === '1001/2')).toBe(false);

        // One `getMessages` for the whole slice, with this chat's ids only — Telegram's message
        // ids are per-chat, so an id from elsewhere would resolve to a different message.
        const asked = factory.clients.flatMap((c) =>
          c.calls.filter((call) => call.startsWith('getMessages')),
        );
        expect(asked).toEqualArray(['getMessages:1001:1,2,3,4,5,6,7,8,9,10']);
      } finally {
        db.close();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
};
