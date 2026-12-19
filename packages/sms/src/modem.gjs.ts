/**
 * ModemManager over GIO on the system bus: the one file of this package with `gi://`.
 *
 * Calls and property names are those of ModemManager's D-Bus API
 * (`org.freedesktop.ModemManager1.Modem.Messaging`, `….Sms`). What it does on a real modem is
 * not measured here; the tests run it against a fake service on a private bus.
 */

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { dialingCodeOfOperator } from './number.ts';
import { sendTimeoutMs, smsParts } from './parts.ts';
import { ModemUnusableError, SmsState, unusableReason } from './port.ts';
import type { ModemPort, ModemSms } from './port.ts';

const NAME = 'org.freedesktop.ModemManager1';
const ROOT = '/org/freedesktop/ModemManager1';
const MODEM = 'org.freedesktop.ModemManager1.Modem';
const MESSAGING = 'org.freedesktop.ModemManager1.Modem.Messaging';
const OBJECT_MANAGER = 'org.freedesktop.DBus.ObjectManager';
const SMS = 'org.freedesktop.ModemManager1.Sms';
/** After a send that timed out, how often to look whether ModemManager finished it, and for how long. */
const LEFT_CHECK_S = 30;
const LEFT_CHECKS = 120;

function call(
  bus: Gio.DBusConnection,
  path: string,
  iface: string,
  method: string,
  params: GLib.Variant | null,
  timeout = -1,
): Promise<GLib.Variant> {
  return new Promise((resolve, reject) => {
    bus.call(NAME, path, iface, method, params, null, Gio.DBusCallFlags.NONE, timeout, null, (_src, res) => {
      try {
        resolve(bus.call_finish(res));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/**
 * Delete a sent copy once ModemManager reports it sent, looking every `LEFT_CHECK_S` seconds; at
 * the latest after an hour, when a send that never finished will not finish any more. Stops when
 * the copy is gone (ModemManager restarted, or someone else deleted it).
 */
function deleteWhenSent(bus: Gio.DBusConnection, modem: string, path: string): void {
  let checks = 0;
  const look = async () => {
    checks += 1;
    try {
      const args = new GLib.Variant('(ss)', [SMS, 'State']);
      const [state] = (await call(bus, path, 'org.freedesktop.DBus.Properties', 'Get', args)).recursiveUnpack() as [
        number,
      ];
      if (state !== SmsState.SENT && checks < LEFT_CHECKS) return schedule();
      await call(bus, modem, MESSAGING, 'Delete', new GLib.Variant('(o)', [path]));
    } catch {
      // The copy is gone already.
    }
  };
  const schedule = () => {
    GLib.timeout_add_seconds(GLib.PRIORITY_LOW, LEFT_CHECK_S, () => {
      void look();
      return GLib.SOURCE_REMOVE;
    });
  };
  schedule();
}

async function readSms(bus: Gio.DBusConnection, path: string): Promise<ModemSms> {
  const reply = await call(bus, path, 'org.freedesktop.DBus.Properties', 'GetAll', new GLib.Variant('(s)', [SMS]));
  const [props] = reply.recursiveUnpack() as [Record<string, unknown>];
  return {
    path,
    state: Number(props.State ?? 0),
    pduType: Number(props.PduType ?? 0),
    number: String(props.Number ?? ''),
    text: String(props.Text ?? ''),
    data: Uint8Array.from((props.Data as ArrayLike<number> | undefined) ?? []),
    timestamp: String(props.Timestamp ?? ''),
    messageReference: Number(props.MessageReference ?? 0),
    deliveryState: Number(props.DeliveryState ?? 0x100),
  };
}

/**
 * The first sign that a modem may have become usable: a modem or its messaging appeared, a
 * modem's `State` changed, or ModemManager took its bus name (again). Other property changes —
 * signal quality ticks every few seconds — are no sign, or a modem without a SIM would wake the
 * reconnect loop all the time.
 */
export function watchModemManager(
  signal: AbortSignal,
  bus: Gio.DBusConnection = Gio.bus_get_sync(Gio.BusType.SYSTEM, null),
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return;
    const ids: number[] = [];
    const done = (fire: boolean): void => {
      for (const id of ids.splice(0)) bus.signal_unsubscribe(id);
      signal.removeEventListener('abort', onAbort);
      if (fire) resolve();
    };
    const onAbort = (): void => done(false);
    signal.addEventListener('abort', onAbort, { once: true });
    const on = (
      sender: string,
      iface: string,
      member: string,
      path: string | null,
      arg0: string | null,
      hit: (params: GLib.Variant) => boolean,
    ): void => {
      ids.push(
        bus.signal_subscribe(sender, iface, member, path, arg0, Gio.DBusSignalFlags.NONE, (...args) => {
          if (ids.length > 0 && hit(args[5] as GLib.Variant)) done(true);
        }),
      );
    };
    on(NAME, OBJECT_MANAGER, 'InterfacesAdded', ROOT, null, (params) => {
      const [, interfaces] = params.recursiveUnpack() as [string, Record<string, unknown>];
      return MODEM in interfaces || MESSAGING in interfaces;
    });
    on(NAME, 'org.freedesktop.DBus.Properties', 'PropertiesChanged', null, MODEM, (params) => {
      const [, changed] = params.recursiveUnpack() as [string, Record<string, unknown>];
      return 'State' in changed;
    });
    on('org.freedesktop.DBus', 'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus', NAME, (params) => {
      const [, , owner] = params.recursiveUnpack() as [string, string, string];
      return owner !== '';
    });
  });
}

/**
 * The first modem that can do messaging, or null when ModemManager is absent or has no modem.
 * A modem without messaging (no SIM, locked, failed) rejects with the reason: ModemManager
 * exports `Messaging` only on a modem that got past its SIM.
 */
export async function openModemManager(
  bus: Gio.DBusConnection = Gio.bus_get_sync(Gio.BusType.SYSTEM, null),
): Promise<ModemPort | null> {
  let objects: Record<string, Record<string, Record<string, unknown>>>;
  try {
    const reply = await call(bus, ROOT, OBJECT_MANAGER, 'GetManagedObjects', null);
    [objects] = reply.recursiveUnpack() as [typeof objects];
  } catch {
    return null;
  }
  const paths = Object.keys(objects).sort();
  const modemPath = paths.find((p) => MESSAGING in objects[p]);
  if (modemPath === undefined) {
    const other = paths.find((p) => MODEM in objects[p]);
    if (other === undefined) return null;
    const props = objects[other][MODEM];
    throw new ModemUnusableError(unusableReason(Number(props.State ?? 0), Number(props.StateFailedReason ?? 0)));
  }
  const modem = modemPath;
  // Each id is unsubscribed once: by its own unsubscribe or by `close`, whichever comes first.
  const subscriptions = new Set<number>();
  const subscribe = (id: number): (() => void) => {
    subscriptions.add(id);
    return () => {
      if (subscriptions.delete(id)) bus.signal_unsubscribe(id);
    };
  };

  // A long text is announced by `Added` when its first part comes, still RECEIVING; when the last
  // part joins, ModemManager only changes its State. These are the ones to look at again then.
  const partials = new Set<string>();
  const notePartial = (sms: ModemSms): ModemSms => {
    if (sms.state === SmsState.RECEIVING) partials.add(sms.path);
    return sms;
  };
  return {
    async list() {
      const reply = await call(bus, modem, MESSAGING, 'List', null);
      const [paths] = reply.recursiveUnpack() as [string[]];
      return Promise.all(paths.map(async (p) => notePartial(await readSms(bus, p))));
    },
    onAdded(listener) {
      const id = bus.signal_subscribe(NAME, MESSAGING, 'Added', modem, null, Gio.DBusSignalFlags.NONE, (...args) => {
        const params = args[5] as GLib.Variant;
        const [path, received] = params.recursiveUnpack() as [string, boolean];
        if (!received) return;
        readSms(bus, path).then((sms) => listener(notePartial(sms)), () => {});
      });
      const changed = bus.signal_subscribe(
        NAME,
        'org.freedesktop.DBus.Properties',
        'PropertiesChanged',
        null,
        SMS,
        Gio.DBusSignalFlags.NONE,
        (...args) => {
          const path = args[2] as string;
          if (!partials.has(path)) return;
          const [, props] = (args[5] as GLib.Variant).recursiveUnpack() as [string, Record<string, unknown>];
          if (props.State === undefined || Number(props.State) === SmsState.RECEIVING) return;
          partials.delete(path);
          readSms(bus, path).then(listener, () => {});
        },
      );
      const offAdded = subscribe(id);
      const offChanged = subscribe(changed);
      return () => {
        offAdded();
        offChanged();
      };
    },
    onGone(listener) {
      let fired = false;
      const fire = (): void => {
        if (fired) return;
        fired = true;
        listener();
      };
      const removed = bus.signal_subscribe(
        NAME,
        OBJECT_MANAGER,
        'InterfacesRemoved',
        ROOT,
        null,
        Gio.DBusSignalFlags.NONE,
        (...args) => {
          const [path, interfaces] = (args[5] as GLib.Variant).recursiveUnpack() as [string, string[]];
          if (path === modem && interfaces.includes(MESSAGING)) fire();
        },
      );
      // A ModemManager that restarts takes its objects with it without a word about each.
      const owner = bus.signal_subscribe(
        'org.freedesktop.DBus',
        'org.freedesktop.DBus',
        'NameOwnerChanged',
        '/org/freedesktop/DBus',
        NAME,
        Gio.DBusSignalFlags.NONE,
        fire,
      );
      const offRemoved = subscribe(removed);
      const offOwner = subscribe(owner);
      return () => {
        offRemoved();
        offOwner();
      };
    },
    async send(number, text) {
      const props = {
        number: GLib.Variant.new_string(number),
        text: GLib.Variant.new_string(text),
        'delivery-report-request': GLib.Variant.new_boolean(true),
      };
      const created = await call(bus, modem, MESSAGING, 'Create', new GLib.Variant('(a{sv})', [props]));
      const [path] = created.recursiveUnpack() as [string];
      let stillSending = false;
      try {
        // A long text goes out part by part, each waiting for the network: the wait grows with it.
        await call(bus, path, SMS, 'Send', null, sendTimeoutMs(smsParts(text).parts)).catch((error: unknown) => {
          // No answer is not "not sent": the text may have left while the reply did not come.
          if (error instanceof GLib.Error && error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT)) {
            stillSending = true;
            throw Object.assign(new Error(error.message), { outcomeUnknown: true });
          }
          throw error;
        });
        // The reference the network gave the text, read before the copy goes; a report carries it back.
        try {
          const args = new GLib.Variant('(ss)', [SMS, 'MessageReference']);
          const reply = await call(bus, path, 'org.freedesktop.DBus.Properties', 'Get', args);
          const [value] = reply.recursiveUnpack() as [unknown];
          return typeof value === 'number' ? value : null;
        } catch {
          return null;
        }
      } finally {
        // Sent or failed, the stored copy is not kept: a failed one would otherwise sit on the modem.
        // One still going out is left alone: deleting it cancels the parts not yet sent, and the
        // other side is left with half a text.
        if (stillSending) deleteWhenSent(bus, modem, path);
        else await call(bus, modem, MESSAGING, 'Delete', new GLib.Variant('(o)', [path])).catch(() => {});
      }
    },
    // The SIM's home network, not Modem3gpp's OperatorCode: that one is the network the phone is
    // on, and while roaming it would give a contact saved as a national number the visited country.
    async dialingCode() {
      const get = async (path: string, iface: string, prop: string) => {
        const args = new GLib.Variant('(ss)', [iface, prop]);
        const reply = await call(bus, path, 'org.freedesktop.DBus.Properties', 'Get', args);
        const [value] = reply.recursiveUnpack() as [unknown];
        return String(value ?? '');
      };
      try {
        const sim = await get(modem, 'org.freedesktop.ModemManager1.Modem', 'Sim');
        if (sim !== '' && sim !== '/') {
          const home = dialingCodeOfOperator(await get(sim, 'org.freedesktop.ModemManager1.Sim', 'OperatorIdentifier'));
          if (home !== null) return home;
        }
      } catch {
        // No SIM details: the network below is the next best guess.
      }
      // Some SIMs report no home network; the network the phone is on is right at home, and only
      // abroad picks the visited country.
      try {
        return dialingCodeOfOperator(await get(modem, 'org.freedesktop.ModemManager1.Modem.Modem3gpp', 'OperatorCode'));
      } catch {
        return null;
      }
    },
    async remove(path) {
      await call(bus, modem, MESSAGING, 'Delete', new GLib.Variant('(o)', [path]));
    },
    async close() {
      for (const id of subscriptions) bus.signal_unsubscribe(id);
      subscriptions.clear();
    },
  };
}
