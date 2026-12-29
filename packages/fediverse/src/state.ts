/**
 * The little a sync has to remember between two runs, in the account's secret file.
 *
 * `arrival` is the newest notification already read. `read` says, per chat, up to which message the
 * person had read when the server last called the whole chat read: the server only marks a conversation
 * unread as a whole, and without this every message of it would count as new.
 */

import type { SecretStore } from '@curlew/store';

/** A store that holds the secret file only while it reads or writes, for a connection that stays open. */
export function reopeningStateStore(open: () => SecretStore): StateStore {
  const using = <T>(work: (store: StateStore) => T): T => {
    const file = open();
    try {
      return work(secretStateStore(file));
    } finally {
      file.close();
    }
  };
  return { load: () => using((store) => store.load()), save: (state) => using((store) => store.save(state)) };
}

const NAMESPACE = 'fediverse.sync';

export interface SyncState {
  arrival: string | null;
  read: Map<string, number>;
}

export interface StateStore {
  load(): SyncState;
  save(state: SyncState): void;
}

export function secretStateStore(store: SecretStore): StateStore {
  return {
    load() {
      const raw = store.get(NAMESPACE, 'read');
      const read = new Map<string, number>();
      try {
        const parsed: unknown = JSON.parse(raw ?? '{}');
        for (const [chatId, seq] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof seq === 'number') read.set(chatId, seq);
        }
      } catch {
        // Unreadable: the marks are learned again, at worst a few messages count as new once.
      }
      return { arrival: store.get(NAMESPACE, 'arrival'), read };
    },
    save(state) {
      store.apply([
        { namespace: NAMESPACE, key: 'arrival', value: state.arrival },
        { namespace: NAMESPACE, key: 'read', value: JSON.stringify(Object.fromEntries(state.read)) },
      ]);
    },
  };
}
