import { describe, expect, it } from '@gjsify/unit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SecretStore } from '@curlew/store';
import {
  accountIdFor,
  connectMatrixClient,
  isRefusedResume,
  loadMatrixSdk,
  SAVE_SYNC_EVERY_MS,
  SAVED_SYNC_NAMESPACE,
  SavedSync,
  setupFetch,
  setupTries,
} from '@curlew/matrix';

const ME = '@me:example.org';
const ANNA = '@anna:example.org';
const ROOM = '!room:example.org';
const OTHER = '!other:example.org';
const BASE = 'https://matrix.example.org/_matrix/client/v3';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

let events = 0;
const state = (type: string, stateKey: string, content: unknown) => ({
  type,
  state_key: stateKey,
  content,
  sender: ANNA,
  event_id: `$${++events}`,
  origin_server_ts: 1_700_000_000_000 + events,
});
const text = (body: string) => ({
  type: 'm.room.message',
  content: { msgtype: 'm.text', body },
  sender: ANNA,
  event_id: `$${++events}`,
  origin_server_ts: 1_700_000_000_000 + events,
});
const joined = (name: string) => ({
  state: {
    events: [
      state('m.room.create', '', { room_version: '10' }),
      state('m.room.member', ME, { membership: 'join' }),
      state('m.room.member', ANNA, { membership: 'join', displayname: 'Anna' }),
      state('m.room.name', '', { name }),
    ],
  },
  timeline: { events: [text(`hello from ${name}`)], limited: true, prev_batch: 'p1' },
});

/** A homeserver of synthetic data; `sync` answers with what follows the given token. */
function server(sync: (since: string | null, signal: AbortSignal | null) => Response | Promise<Response>) {
  const asked: Array<string | null> = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/sync')) {
      const since = new URL(url).searchParams.get('since');
      asked.push(since);
      return sync(since, init?.signal ?? null);
    }
    if (url.endsWith('/filter')) return json(200, { filter_id: 'f1' });
    if (url.includes('/pushrules')) return json(200, { global: {} });
    if (url.includes('/capabilities')) return json(200, { capabilities: {} });
    if (url.endsWith('/versions')) return json(200, { versions: ['v1.11'] });
    if (url.includes('/keys/upload')) return json(200, { one_time_key_counts: { signed_curve25519: 50 } });
    if (url.includes('/keys/query')) return json(200, { device_keys: {} });
    return json(404, { errcode: 'M_NOT_FOUND', error: 'not found' });
  }) as typeof globalThis.fetch;
  return { fetch, asked };
}

/** The long poll of a quiet server: no answer until the client goes. */
const quiet = (signal: AbortSignal | null): Promise<Response> =>
  new Promise((_resolve, reject) => {
    const gone = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    if (signal?.aborted) gone();
    else signal?.addEventListener('abort', gone, { once: true });
  });

const withStore = async (body: (store: SecretStore) => Promise<void>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-matrix-resume-'));
  const store = SecretStore.open(join(dir, 'resume.db'));
  try {
    await body(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};
const connect = (store: SecretStore, fetch: typeof globalThis.fetch) =>
  connectMatrixClient({
    homeserver: 'https://matrix.example.org',
    userId: ME,
    deviceId: 'DEVICE',
    accessToken: 'synthetic-token',
    store,
    accountId: accountIdFor(ME),
    fetch,
  });
const savedToken = (store: SecretStore): string | null => {
  const meta = store.get(SAVED_SYNC_NAMESPACE, 'meta');
  return meta === null ? null : (JSON.parse(meta) as { nextBatch: string }).nextBatch;
};

export default async () => {
  await describe('Matrix: resuming the sync', async () => {
    await it('asks a restart only for what is new, and still knows every room', async () => {
      await withStore(async (store) => {
        const first = server((since, signal) =>
          since === null
            ? json(200, {
                next_batch: 's1',
                rooms: { join: { [ROOM]: joined('Garden'), [OTHER]: joined('Choir') } },
              })
            : quiet(signal),
        );
        const before = await connect(store, first.fetch);
        const rooms = await before.listRooms();
        await before.close();
        expect(first.asked[0]).toBe(null);
        expect(savedToken(store)).toBe('s1');

        const second = server((since, signal) =>
          since === 's1'
            ? json(200, {
                next_batch: 's2',
                rooms: {
                  join: { [ROOM]: { timeline: { events: [text('new')], limited: false, prev_batch: 'p2' } } },
                  leave: {
                    [OTHER]: { timeline: { events: [state('m.room.member', ME, { membership: 'leave' })] } },
                  },
                },
              })
            : quiet(signal),
        );
        const after = await connect(store, second.fetch);
        const again = await after.listRooms();
        await after.close();
        expect(second.asked[0]).toBe('s1');
        const garden = (list: typeof rooms) => list.find((r) => r.roomId === ROOM)!;
        expect(rooms.length).toBe(2);
        expect(again.map((r) => r.roomId)).toEqualArray([ROOM]);
        expect(garden(again).name).toBe('Garden');
        expect(
          garden(again)
            .members.map((m) => m.displayName)
            .join(),
        ).toBe('Anna');
        expect(garden(again).lastEventTs! > garden(rooms).lastEventTs!).toBe(true);
        expect(savedToken(store)).toBe('s2');
        expect([...store.load(SAVED_SYNC_NAMESPACE).keys()].sort()).toEqualArray([`join/${ROOM}`, 'meta']);
      });
    });

    await it('is connected only once the server answered, not from the saved state', async () => {
      await withStore(async (store) => {
        const full = server((since, signal) =>
          since === null
            ? json(200, { next_batch: 's1', rooms: { join: { [ROOM]: joined('Garden') } } })
            : quiet(signal),
        );
        await (await connect(store, full.fetch)).close();
        let answer: (response: Response) => void = () => {};
        const slow = server((since, signal) =>
          since === 's1' ? new Promise<Response>((resolve) => (answer = resolve)) : quiet(signal),
        );
        let connected = false;
        const connecting = connect(store, slow.fetch).then((api) => ((connected = true), api));
        while (slow.asked.length === 0) await new Promise((r) => setTimeout(r, 10));
        await new Promise((r) => setTimeout(r, 100));
        expect(connected).toBe(false);
        answer(json(200, { next_batch: 's2' }));
        await (await connecting).close();
        expect(savedToken(store)).toBe('s2');
      });
    });

    await it('starts anew when the server refuses the token', async () => {
      await withStore(async (store) => {
        const full = () =>
          server((since, signal) =>
            since === null
              ? json(200, { next_batch: 's1', rooms: { join: { [ROOM]: joined('Garden') } } })
              : quiet(signal),
          );
        await (await connect(store, full().fetch)).close();
        // The SDK alone would go on asking with the refused token.
        const refusing = server((since, signal) =>
          since === null
            ? json(200, { next_batch: 't1', rooms: { join: { [ROOM]: joined('Orchard') } } })
            : since === 's1'
              ? json(400, { errcode: 'M_INVALID_PARAM', error: 'bad since' })
              : quiet(signal),
        );
        const api = await connect(store, refusing.fetch);
        const names = (await api.listRooms()).map((r) => r.name);
        await api.close();
        expect(refusing.asked.slice(0, 2)).toEqualArray(['s1', null]);
        expect(names).toEqualArray(['Orchard']);
        expect(savedToken(store)).toBe('t1');
      });
    });

    await it('never saves the token of a response it did not process', async () => {
      await withStore(async (store) => {
        const sdk = await loadMatrixSdk();
        let clock = 0;
        const make = (device = 'DEVICE') =>
          new SavedSync(new sdk.SyncAccumulator(), store, device, () => clock);
        const reply = (token: string) =>
          ({
            next_batch: token,
            rooms: { join: { [ROOM]: joined('Garden') } },
            account_data: { events: [] },
          }) as never;
        const one = make();
        expect(one.load()).toBe(null);
        one.add(reply('s1'));
        expect(one.due).toBe(true);
        one.write();
        one.add(reply('s2'));
        // Not each answer is written: a killed process repeats a few minutes.
        expect(one.due).toBe(false);
        clock += SAVE_SYNC_EVERY_MS;
        expect(one.due).toBe(true);
        one.stop();
        one.add(reply('s3'));
        one.write();
        expect(savedToken(store)).toBe('s1');
        // Nor does a file that cannot be written end the connection.
        const full = make();
        full.load();
        full.add(reply('s9'));
        const { apply } = store;
        const { warn } = console;
        let warned = 0;
        store.apply = () => {
          throw new Error('disk full');
        };
        console.warn = () => void warned++;
        try {
          full.write();
        } finally {
          store.apply = apply;
          console.warn = warn;
        }
        expect(warned).toBe(1);
        expect(savedToken(store)).toBe('s1');
        const two = make();
        expect(two.load()?.nextBatch).toBe('s1');
        two.drop();
        expect(store.load(SAVED_SYNC_NAMESPACE).size).toBe(0);
        const three = make();
        three.load();
        three.add(reply('s4'));
        three.write();
        // A new login is a new device: the old token would skip the keys sent to it.
        expect(make('DEVICE2').load()).toBe(null);
        expect(savedToken(store)).toBe(null);
      });
    });

    await it('writes every room again when another process wrote in between', async () => {
      await withStore(async (store) => {
        const sdk = await loadMatrixSdk();
        const make = () => new SavedSync(new sdk.SyncAccumulator(), store, 'DEVICE');
        const reply = (token: string, rooms: Record<string, unknown>) =>
          ({ next_batch: token, rooms: { join: rooms }, account_data: { events: [] } }) as never;
        const nameOf = (roomId: string) =>
          store.get(SAVED_SYNC_NAMESPACE, `join/${roomId}`)?.includes('"new"');
        const seed = make();
        seed.load();
        seed.add(reply('s1', { [ROOM]: joined('old'), [OTHER]: joined('old') }));
        seed.write();
        const ahead = make();
        const behind = make();
        ahead.load();
        behind.load();
        ahead.add(reply('s5', { [ROOM]: joined('new') }));
        ahead.write();
        behind.add(reply('s3', { [ROOM]: joined('old') }));
        behind.write();
        expect(nameOf(ROOM)).toBe(false);
        ahead.add(reply('s6', { [OTHER]: joined('new') }));
        ahead.write();
        expect([nameOf(ROOM), nameOf(OTHER)]).toEqualArray([true, true]);
        expect(savedToken(store)).toBe('s6');
      });
    });
  });

  await describe('Matrix: requests while connecting', async () => {
    await it('tries again only what may be repeated', () => {
      expect(setupTries('GET', `${BASE}/pushrules/`)?.length).toBe(3);
      expect(setupTries('POST', `${BASE}/user/x/filter`)?.length).toBe(3);
      expect(setupTries('POST', `${BASE}/keys/upload`)).toBe(null);
      expect(setupTries('PUT', `${BASE}/sendToDevice/m.room_key/1`)).toBe(null);
      expect(setupTries('GET', `${BASE}/sync?timeout=0`)).toBe(null);
      // The last try of a resumed sync has no limit of ours.
      expect(setupTries('GET', `${BASE}/sync?since=s1`)?.at(-1)).toBe(null);
    });

    await it('leaves a silent connection and goes on with the next', async () => {
      let calls = 0;
      let setting = true;
      const fetch = (async (_input: unknown, init?: RequestInit) =>
        ++calls === 1 ? quiet(init?.signal ?? null) : json(200, {})) as typeof globalThis.fetch;
      const patient = setupFetch(
        fetch,
        () => setting,
        () => [20, 20],
      );
      expect((await patient(`${BASE}/versions`)).status).toBe(200);
      expect(calls).toBe(2);
      // An error is an answer: it goes to the caller at once.
      const broken = setupFetch(
        async () => Promise.reject(new Error('refused')),
        () => true,
        () => [20, 20],
      );
      let message = '';
      await broken(`${BASE}/versions`).catch((e: Error) => (message = e.message));
      expect(message).toBe('refused');
      // The caller's own abort ends it too, and once connected nothing is limited.
      const caller = new AbortController();
      const silent = setupFetch(
        async (_i, init) => quiet(init?.signal ?? null),
        () => setting,
        () => [5000],
      );
      const waiting = silent(`${BASE}/versions`, { signal: caller.signal }).catch((e: Error) => e.name);
      caller.abort();
      expect(await waiting).toBe('AbortError');
      setting = false;
      calls = 0;
      const plain = patient(`${BASE}/versions`, { signal: caller.signal }).catch(() => 'waited');
      expect(await plain).toBe('waited');
      expect(calls).toBe(1);
    });

    await it('knows a refused token from a dead login or a busy server', () => {
      expect(isRefusedResume(`${BASE}/sync?since=s1`, 400)).toBe(true);
      expect(isRefusedResume(`${BASE}/sync?since=s1`, 401)).toBe(false);
      expect(isRefusedResume(`${BASE}/sync?since=s1`, 429)).toBe(false);
      expect(isRefusedResume(`${BASE}/sync?since=s1`, 502)).toBe(false);
      expect(isRefusedResume(`${BASE}/sync`, 400)).toBe(false);
    });
  });
};
