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
import type { ModemPort, ModemSms } from './port.ts';

const NAME = 'org.freedesktop.ModemManager1';
const ROOT = '/org/freedesktop/ModemManager1';
const MESSAGING = 'org.freedesktop.ModemManager1.Modem.Messaging';
const SMS = 'org.freedesktop.ModemManager1.Sms';
/** A send waits for the network; Atoll's measured-by-use ceiling is five minutes. */
const SEND_TIMEOUT_MS = 300_000;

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
  };
}

/** The first modem that can do messaging, or null when ModemManager is absent or has none. */
export async function openModemManager(
  bus: Gio.DBusConnection = Gio.bus_get_sync(Gio.BusType.SYSTEM, null),
): Promise<ModemPort | null> {
  let modemPath: string | null = null;
  try {
    const reply = await call(bus, ROOT, 'org.freedesktop.DBus.ObjectManager', 'GetManagedObjects', null);
    const [objects] = reply.recursiveUnpack() as [Record<string, Record<string, unknown>>];
    modemPath = Object.keys(objects).sort().find((p) => MESSAGING in objects[p]) ?? null;
  } catch {
    return null;
  }
  if (modemPath === null) return null;
  const modem = modemPath;
  const subscriptions: number[] = [];

  return {
    async list() {
      const reply = await call(bus, modem, MESSAGING, 'List', null);
      const [paths] = reply.recursiveUnpack() as [string[]];
      return Promise.all(paths.map((p) => readSms(bus, p)));
    },
    onAdded(listener) {
      const id = bus.signal_subscribe(NAME, MESSAGING, 'Added', modem, null, Gio.DBusSignalFlags.NONE, (...args) => {
        const params = args[5] as GLib.Variant;
        const [path, received] = params.recursiveUnpack() as [string, boolean];
        if (!received) return;
        readSms(bus, path).then(listener, () => {});
      });
      subscriptions.push(id);
      return () => bus.signal_unsubscribe(id);
    },
    async send(number, text) {
      const props = {
        number: GLib.Variant.new_string(number),
        text: GLib.Variant.new_string(text),
        'delivery-report-request': GLib.Variant.new_boolean(true),
      };
      const created = await call(bus, modem, MESSAGING, 'Create', new GLib.Variant('(a{sv})', [props]));
      const [path] = created.recursiveUnpack() as [string];
      try {
        await call(bus, path, SMS, 'Send', null, SEND_TIMEOUT_MS).catch((error: unknown) => {
          // No answer is not "not sent": the text may have left while the reply did not come.
          if (error instanceof GLib.Error && error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.TIMED_OUT)) {
            throw Object.assign(new Error(error.message), { outcomeUnknown: true });
          }
          throw error;
        });
      } finally {
        // Sent or failed, the stored copy is not kept: a failed one would otherwise sit on the modem.
        await call(bus, modem, MESSAGING, 'Delete', new GLib.Variant('(o)', [path])).catch(() => {});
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
        if (sim === '' || sim === '/') return null;
        return dialingCodeOfOperator(await get(sim, 'org.freedesktop.ModemManager1.Sim', 'OperatorIdentifier'));
      } catch {
        return null;
      }
    },
    async remove(path) {
      await call(bus, modem, MESSAGING, 'Delete', new GLib.Variant('(o)', [path]));
    },
    async close() {
      for (const id of subscriptions.splice(0)) bus.signal_unsubscribe(id);
    },
  };
}
