/**
 * The own position through the Location portal, which asks the person the first time and works inside a
 * sandbox too. Nothing is asked for until `locate` runs, and the source is off again after `stop`.
 */

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import { positionOf, type Position } from './share-location-model.ts';

const NAME = 'org.freedesktop.portal.Desktop';
const PATH = '/org/freedesktop/portal/desktop';
const LOCATION = 'org.freedesktop.portal.Location';
const REQUEST = 'org.freedesktop.portal.Request';
const SESSION = 'org.freedesktop.portal.Session';
/** The portal's "exact"; a coarser position would share the wrong street. */
const EXACT = 5;

export interface LocateHandlers {
  onPosition(position: Position): void;
  /** Location is off, was not allowed, or the portal failed; nothing more comes. */
  onUnavailable(): void;
}

const call = (
  bus: Gio.DBusConnection,
  path: string,
  iface: string,
  method: string,
  args: GLib.Variant | null,
): Promise<GLib.Variant> =>
  new Promise((resolve, reject) => {
    // No timeout of its own: `Start` may wait for the person's answer.
    bus.call(NAME, path, iface, method, args, null, Gio.DBusCallFlags.NONE, 120_000, null, (_b, res) => {
      try {
        resolve(bus.call_finish(res));
      } catch (err) {
        reject(err);
      }
    });
  });

/** Whether this machine can be asked for its position at all: the desktop has the portal. */
export async function canLocate(): Promise<boolean> {
  try {
    const bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
    await call(
      bus,
      PATH,
      'org.freedesktop.DBus.Properties',
      'Get',
      new GLib.Variant('(ss)', [LOCATION, 'version']),
    );
    return true;
  } catch {
    return false;
  }
}

/** Asks for the position and reports every update until the returned function is called. */
export function locate(handlers: LocateHandlers): () => void {
  let stopped = false;
  let session: string | null = null;
  const subscriptions: number[] = [];
  let bus: Gio.DBusConnection;
  try {
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, null);
  } catch {
    handlers.onUnavailable();
    return () => {};
  }
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    for (const id of subscriptions) bus.signal_unsubscribe(id);
    if (session !== null) call(bus, session, SESSION, 'Close', null).catch(() => {});
  };
  const fail = (): void => {
    if (stopped) return;
    stop();
    handlers.onUnavailable();
  };
  const listen = (iface: string, signal: string, path: string, done: (args: GLib.Variant) => void): void => {
    subscriptions.push(
      bus.signal_subscribe(
        NAME,
        iface,
        signal,
        path,
        null,
        Gio.DBusSignalFlags.NONE,
        (_c, _s, _p, _i, _n, args) => {
          if (!stopped) done(args);
        },
      ),
    );
  };
  const token = `curlew_${GLib.uuid_string_random().replaceAll('-', '')}`;
  const start = async (): Promise<void> => {
    const [handle] = (
      await call(
        bus,
        PATH,
        LOCATION,
        'CreateSession',
        new GLib.Variant('(a{sv})', [
          {
            session_handle_token: GLib.Variant.new_string(token),
            accuracy: GLib.Variant.new_uint32(EXACT),
          },
        ]),
      )
    ).recursiveUnpack() as [string];
    session = handle;
    if (stopped) {
      call(bus, handle, SESSION, 'Close', null).catch(() => {});
      return;
    }
    // Both before `Start`, whose answers may come at once.
    listen(LOCATION, 'LocationUpdated', PATH, (args) => {
      const [from, values] = args.recursiveUnpack() as [string, Record<string, unknown>];
      const position = from === handle ? positionOf(values) : null;
      if (position) handlers.onPosition(position);
    });
    const sender = (bus.get_unique_name() ?? '').slice(1).replaceAll('.', '_');
    listen(REQUEST, 'Response', `${PATH}/request/${sender}/${token}`, (args) => {
      const [response] = args.recursiveUnpack() as [number, unknown];
      if (response !== 0) fail();
    });
    await call(
      bus,
      PATH,
      LOCATION,
      'Start',
      new GLib.Variant('(osa{sv})', [handle, '', { handle_token: GLib.Variant.new_string(token) }]),
    );
  };
  start().catch(fail);
  return stop;
}
