/**
 * Where the last `/sync` ended, kept in the account's secret file, so a restart asks the server
 * only for what is new. Without it every connection is an initial sync: the server gathers all
 * rooms again, which took matrix.org between 18 s and more than two minutes.
 *
 * The SDK's `SyncAccumulator` folds the responses into one; this module moves the result in and
 * out of the `SecretStore`, one row per room, and writes only the rooms that changed.
 *
 * ORDER MATTERS. Resuming from a token tells the server that everything before it arrived, and it
 * then deletes the room keys it had queued for this device. So a token is written only after the
 * crypto store holding those keys, and never for a response that was not processed whole. An
 * older token is always safe: the server repeats what came after it.
 */

import type { SecretChange, SecretStore } from '@curlew/store';
import type { ISyncResponse, SyncAccumulator } from 'matrix-js-sdk';
import type { ISavedSync } from 'matrix-js-sdk/lib/store/index.js';

export const SAVED_SYNC_NAMESPACE = 'sync';
const META = 'meta';
/** Raised when the rows change shape; a file of another version is dropped and synced anew. */
const FORMAT = 1;
/** How far a killed process may fall behind; a clean end writes the last state anyway. */
export const SAVE_SYNC_EVERY_MS = 10 * 60_000;

const CATEGORIES = ['join', 'invite', 'knock'] as const;
type Rooms = Record<string, Record<string, unknown> | undefined>;

interface Meta {
  format: number;
  deviceId: string;
  nextBatch: string;
  accountData: ISavedSync['accountData'];
}

export class SavedSync {
  /** Rooms a response touched since the last write. */
  readonly #touched = new Set<string>();
  /** The row keys in the file, to delete the ones of rooms that are gone. */
  #rows = new Set<string>();
  /** The token this object last read or wrote; another one in the file is another process's. */
  #token: string | null = null;
  #writtenAt = Number.NEGATIVE_INFINITY;
  #pending = false;
  #broken = false;

  constructor(
    private readonly accumulator: SyncAccumulator,
    private readonly store: SecretStore,
    private readonly deviceId: string,
    private readonly now: () => number = Date.now,
  ) {}

  /** What the file holds for this device, or null; it is then the base the next responses add to. */
  load(): ISavedSync | null {
    const rows = this.store.load(SAVED_SYNC_NAMESPACE);
    this.#rows = new Set(rows.keys());
    const meta = this.#metaOf(rows.get(META));
    if (meta === null) {
      this.forget();
      return null;
    }
    const rooms: Rooms = { join: {}, invite: {}, knock: {}, leave: {} };
    try {
      for (const [key, json] of rows) {
        if (key === META) continue;
        const slash = key.indexOf('/');
        const category = rooms[key.slice(0, slash)];
        if (category) category[key.slice(slash + 1)] = JSON.parse(json);
      }
    } catch {
      this.forget();
      return null;
    }
    const roomsData = rooms as unknown as ISavedSync['roomsData'];
    this.accumulator.accumulate(
      { next_batch: meta.nextBatch, rooms: roomsData, account_data: { events: meta.accountData } },
      true,
    );
    this.#token = meta.nextBatch;
    return { nextBatch: meta.nextBatch, roomsData, accountData: meta.accountData };
  }

  /** Adds a response that was processed whole and whose keys the crypto store has on disk. */
  add(response: ISyncResponse): void {
    if (this.#broken) return;
    this.accumulator.accumulate(response);
    this.#pending = true;
    for (const rooms of Object.values(response.rooms ?? {})) {
      for (const roomId of Object.keys(rooms ?? {})) this.#touched.add(roomId);
    }
  }

  /** The first response is worth a write at once, later ones every {@link SAVE_SYNC_EVERY_MS}. */
  get due(): boolean {
    return this.#pending && this.now() - this.#writtenAt >= SAVE_SYNC_EVERY_MS;
  }

  /**
   * Writes what changed. Call it only after the crypto store was saved. A write that fails (a full
   * disk) leaves the older state in the file, which is safe, and never ends the connection.
   */
  write(): void {
    if (this.#broken || !this.#pending) return;
    try {
      this.#write();
    } catch (err) {
      this.stop();
      console.warn(`matrix: the sync state was not saved (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  #write(): void {
    const { nextBatch, roomsData, accountData } = this.accumulator.getJSON(true);
    if (!nextBatch) return;
    // Another process of the same account wrote in between: its rows are older or newer than ours.
    const foreign =
      this.#metaOf(this.store.get(SAVED_SYNC_NAMESPACE, META) ?? undefined)?.nextBatch !== this.#token;
    if (foreign) this.#rows = new Set(this.store.load(SAVED_SYNC_NAMESPACE).keys());

    const data = roomsData as unknown as Rooms;
    const changes: SecretChange[] = [];
    const put = (key: string, value: unknown) => {
      if (value === undefined) {
        if (this.#rows.delete(key)) changes.push({ namespace: SAVED_SYNC_NAMESPACE, key, value: null });
        return;
      }
      this.#rows.add(key);
      changes.push({ namespace: SAVED_SYNC_NAMESPACE, key, value: JSON.stringify(value) });
    };
    const roomIds = foreign
      ? new Set([
          ...CATEGORIES.flatMap((c) => Object.keys(data[c] ?? {})),
          ...[...this.#rows].filter((k) => k !== META).map((k) => k.slice(k.indexOf('/') + 1)),
        ])
      : this.#touched;
    for (const roomId of roomIds) {
      for (const category of CATEGORIES) {
        const room = data[category]?.[roomId];
        // The accumulator gives the state twice, before and after the timeline; the SDK reads the
        // second where it is there.
        put(
          `${category}/${roomId}`,
          room !== undefined && category === 'join' ? { ...(room as object), state: { events: [] } } : room,
        );
      }
    }
    put(META, { format: FORMAT, deviceId: this.deviceId, nextBatch, accountData } satisfies Meta);
    this.store.apply(changes);
    this.#token = nextBatch;
    this.#touched.clear();
    this.#pending = false;
    this.#writtenAt = this.now();
  }

  /** From here on nothing is written: a response was not processed, so its token must not count. */
  stop(): void {
    this.#broken = true;
  }

  /** Drops the saved state, so the next connection starts from the whole; writes nothing more. */
  drop(): void {
    this.stop();
    try {
      this.forget();
    } catch {
      // The next connection meets the same refusal and drops it then.
    }
  }

  private forget(): void {
    this.store.apply([...this.#rows].map((key) => ({ namespace: SAVED_SYNC_NAMESPACE, key, value: null })));
    this.#rows.clear();
    this.#token = null;
  }

  #metaOf(json: string | undefined): Meta | null {
    if (json === undefined) return null;
    try {
      const meta = JSON.parse(json) as Partial<Meta>;
      const ours = meta.format === FORMAT && meta.deviceId === this.deviceId;
      return ours && typeof meta.nextBatch === 'string' && Array.isArray(meta.accountData)
        ? (meta as Meta)
        : null;
    } catch {
      return null;
    }
  }
}
