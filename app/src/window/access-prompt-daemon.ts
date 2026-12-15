/**
 * The daemon's access questions over the session bus: `PendingAccess` at start and after every
 * `AccessPending` signal, `AnswerAccess` and `AccessShown` for what the person did. The daemon
 * accepts the last two only from this process (it owns the application's bus name).
 */

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';

import { demoActive } from '../core/demo/active.ts';
import {
  DAEMON_BUS_NAME,
  DAEMON_INTERFACE,
  DAEMON_OBJECT_PATH,
  DAEMON_WIRE_VERSION,
  parseDaemonAccessAck,
  parseDaemonPendingReply,
} from '../core/lib/daemon-bus.ts';
import { reportWireMismatch } from '../core/lib/wire-mismatch.ts';
import type { AccessQuestionSource } from './access-prompt.ts';

const CALL_TIMEOUT_MS = 10_000;

export function gioAccessQuestionSource(): AccessQuestionSource {
  let connection: Gio.DBusConnection | null = null;
  if (!demoActive()) {
    try {
      connection = Gio.bus_get_sync(Gio.BusType.SESSION, null);
    } catch {
      // No session bus: no daemon, so no question to show.
    }
  }
  const call = (method: string, argument: string | null): Promise<string> =>
    new Promise((resolve, reject) => {
      const bus = connection;
      if (!bus) {
        reject(new Error('no session bus'));
        return;
      }
      bus.call(
        DAEMON_BUS_NAME,
        DAEMON_OBJECT_PATH,
        DAEMON_INTERFACE,
        method,
        argument === null ? null : new GLib.Variant('(s)', [argument]),
        new GLib.VariantType('(s)'),
        Gio.DBusCallFlags.NO_AUTO_START,
        CALL_TIMEOUT_MS,
        null,
        (_source, result) => {
          try {
            resolve((bus.call_finish(result!).recursiveUnpack() as [string])[0]);
          } catch (error) {
            reject(error as Error);
          }
        },
      );
    });

  return {
    pending: async () => {
      try {
        return parseDaemonPendingReply(await call('PendingAccess', null)).pending;
      } catch (error) {
        reportWireMismatch(error);
        return [];
      }
    },
    answer: async (id, choice) => {
      const reply = await call('AnswerAccess', JSON.stringify({ v: DAEMON_WIRE_VERSION, id, choice }));
      parseDaemonAccessAck(reply);
    },
    shown: (id) => {
      call('AccessShown', JSON.stringify({ v: DAEMON_WIRE_VERSION, id })).catch(() => {});
    },
    subscribe: (onChange) => {
      const bus = connection;
      if (!bus) return () => {};
      const subscription = bus.signal_subscribe(
        DAEMON_BUS_NAME,
        DAEMON_INTERFACE,
        'AccessPending',
        DAEMON_OBJECT_PATH,
        null,
        Gio.DBusSignalFlags.NONE,
        (() => onChange()) as unknown as Parameters<Gio.DBusConnection['signal_subscribe']>[6],
      );
      // A daemon that starts (or restarts) after the window has questions this window has not seen.
      const watch = Gio.bus_watch_name_on_connection(
        bus,
        DAEMON_BUS_NAME,
        Gio.BusNameWatcherFlags.NONE,
        () => onChange(),
        null,
      );
      return () => {
        Gio.bus_unwatch_name(watch);
        bus.signal_unsubscribe(subscription);
      };
    },
  };
}
