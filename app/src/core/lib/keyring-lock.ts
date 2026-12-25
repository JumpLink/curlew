/**
 * Is the keyring that holds the mail passwords locked? Asked over the Secret Service API, which
 * gnome-keyring, oo7 and KWallet all speak.
 *
 * After an automatic login nothing has unlocked it: every mail account then fails with
 * `credentials-unavailable`, and the person sees only that no mail arrives.
 *
 * Reads the lock state of the default collection, never an item. Nothing here starts the service or
 * opens a prompt by itself; only `unlock()` does, on a press.
 */

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';

const NAME = 'org.freedesktop.secrets';
const PATH = '/org/freedesktop/secrets';
const SERVICE = 'org.freedesktop.Secret.Service';
const COLLECTION = 'org.freedesktop.Secret.Collection';
const PROMPT = 'org.freedesktop.Secret.Prompt';

/** Not every service reports an unlock, so a locked one is asked again this often. */
export const LOCKED_POLL_MS = 20_000;
const CALL_TIMEOUT_MS = 10_000;

export interface KeyringLock {
  /** Ask the service to unlock; it shows its own password prompt. Rejects when it cannot. */
  unlock(): Promise<void>;
  stop(): void;
}

/**
 * Follow the lock. `onChange` hears the first state and every change; `null` is "nobody to ask" (no
 * session bus, no service, a sandbox without access, no default collection).
 */
export function followKeyringLock(
  onChange: (locked: boolean | null) => void,
  { pollMs = LOCKED_POLL_MS }: { pollMs?: number } = {},
): KeyringLock {
  let connection: Gio.DBusConnection;
  try {
    connection = Gio.bus_get_sync(Gio.BusType.SESSION, null);
  } catch {
    onChange(null);
    return { unlock: () => Promise.reject(new Error('no session bus')), stop: () => {} };
  }

  let stopped = false;
  let known: boolean | null | undefined;
  let poll: ReturnType<typeof setTimeout> | null = null;
  let asking = false;
  let askAgain = false;

  const call = (
    path: string,
    iface: string,
    method: string,
    params: GLib.Variant | null,
    reply: string,
  ): Promise<unknown[]> =>
    new Promise((resolve, reject) => {
      connection.call(
        NAME,
        path,
        iface,
        method,
        params,
        new GLib.VariantType(reply),
        Gio.DBusCallFlags.NO_AUTO_START,
        CALL_TIMEOUT_MS,
        null,
        (_source, result) => {
          try {
            resolve(connection.call_finish(result!).recursiveUnpack() as unknown[]);
          } catch (error) {
            reject(error as Error);
          }
        },
      );
    });

  /** The default collection, or null when the service has none yet. */
  const defaultCollection = async (): Promise<string | null> => {
    const [path] = await call(PATH, SERVICE, 'ReadAlias', new GLib.Variant('(s)', ['default']), '(o)');
    return path === '/' ? null : (path as string);
  };
  const readLocked = async (): Promise<boolean | null> => {
    try {
      const collection = await defaultCollection();
      if (collection === null) return null;
      const property = new GLib.Variant('(ss)', [COLLECTION, 'Locked']);
      const [locked] = await call(collection, 'org.freedesktop.DBus.Properties', 'Get', property, '(v)');
      return locked === true;
    } catch {
      return null;
    }
  };

  const refresh = async (): Promise<void> => {
    if (asking) {
      askAgain = true;
      return;
    }
    asking = true;
    let state: boolean | null;
    do {
      askAgain = false;
      state = await readLocked();
    } while (askAgain && !stopped);
    asking = false;
    if (stopped) return;
    if (poll !== null) clearTimeout(poll);
    poll = state === true ? setTimeout(() => void refresh(), pollMs) : null;
    if (state === known) return;
    known = state;
    onChange(state);
  };

  // Which signal says it differs (`CollectionChanged`, `PropertiesChanged`), so any of them is a
  // reason to look. A changed item makes one too; the look is two small calls.
  const subscription = connection.signal_subscribe(
    NAME,
    null,
    null,
    null,
    null,
    Gio.DBusSignalFlags.NONE,
    () => void refresh(),
  );
  const watch = Gio.bus_watch_name_on_connection(
    connection,
    NAME,
    Gio.BusNameWatcherFlags.NONE,
    () => void refresh(),
    () => void refresh(),
  );

  return {
    unlock: async () => {
      const collection = await defaultCollection();
      if (collection === null) throw new Error('the keyring has no default collection');
      const [, prompt] = await call(PATH, SERVICE, 'Unlock', new GLib.Variant('(ao)', [[collection]]), '(aoo)');
      // "/" means that it needed no prompt. The prompt's own answer is not awaited: the lock state is
      // what counts, and it is followed anyway.
      if (prompt !== '/') await call(prompt as string, PROMPT, 'Prompt', new GLib.Variant('(s)', ['']), '()');
      await refresh();
    },
    stop: () => {
      stopped = true;
      if (poll !== null) clearTimeout(poll);
      Gio.bus_unwatch_name(watch);
      connection.signal_unsubscribe(subscription);
    },
  };
}
