/**
 * The keyring lock and the wake-up signal against a fake Secret Service and a fake logind on a
 * private bus (`gjsify run test:sync-nudges`, which points the system bus at the same private one).
 * It never touches the person's keyring.
 */

import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';

import { followKeyringLock } from '../../src/core/lib/keyring-lock.ts';
import { gioSyncNudges } from '../../src/core/lib/sync-nudges.ts';

const ROOT = '/org/freedesktop/secrets';
const LOGIN = `${ROOT}/collection/login`;
const ASK = `${ROOT}/prompt/p1`;

const XML = `<node>
  <interface name="org.freedesktop.Secret.Service">
    <method name="ReadAlias"><arg type="s" direction="in"/><arg type="o" direction="out"/></method>
    <method name="Unlock"><arg type="ao" direction="in"/><arg type="ao" direction="out"/><arg type="o" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.Secret.Collection"><property name="Locked" type="b" access="read"/></interface>
  <interface name="org.freedesktop.Secret.Prompt"><method name="Prompt"><arg type="s" direction="in"/></method></interface>
</node>`;

const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null);
const [service, collection, prompt] = Gio.DBusNodeInfo.new_for_xml(XML).interfaces;
let locked = true;
let alias = LOGIN;
let prompts = 0;
const announce = (): void => {
  conn.emit_signal(null, ROOT, service.name, 'CollectionChanged', new GLib.Variant('(o)', [LOGIN]));
};
conn.register_object(
  ROOT,
  service,
  (_c, _s, _p, _i, method, _params, invocation) => {
    if (method === 'ReadAlias') invocation.return_value(new GLib.Variant('(o)', [alias]));
    else invocation.return_value(new GLib.Variant('(aoo)', [[], ASK]));
  },
  null,
  null,
);
conn.register_object(LOGIN, collection, null, () => new GLib.Variant('b', locked), null);
conn.register_object(
  ASK,
  prompt,
  (_c, _s, _p, _i, _m, _params, invocation) => {
    prompts++;
    invocation.return_value(null);
    // The person types the password.
    locked = false;
    announce();
  },
  null,
  null,
);

const own = (name: string): Promise<number> =>
  new Promise((resolve) => {
    const id = Gio.bus_own_name_on_connection(
      conn,
      name,
      Gio.BusNameOwnerFlags.NONE,
      () => resolve(id),
      null,
    );
  });
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let failures = 0;
const check = (name: string, ok: boolean, detail: unknown = ''): void => {
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name} ${detail === '' ? '' : JSON.stringify(detail)}`);
  if (!ok) failures++;
};

const states: Array<boolean | null> = [];
const lock = followKeyringLock((state) => states.push(state), { pollMs: 150 });
await wait(200);
check('no service: nobody to ask', states.at(-1) === null, states);

const nameId = await own('org.freedesktop.secrets');
await wait(200);
check('a locked keyring is reported', states.at(-1) === true, states);

const nudges: string[] = [];
const stop = gioSyncNudges((reason) => nudges.push(reason));
await wait(200);
check('a locked keyring alone nudges nothing', !nudges.includes('keyring unlocked'), nudges);

await lock.unlock();
await wait(200);
check('unlock opens the prompt of the service', prompts === 1, prompts);
check('the unlock is reported', states.at(-1) === false, states);
check('and it nudges the sync', nudges.includes('keyring unlocked'), nudges);

locked = true;
announce();
await wait(200);
locked = false; // without a signal, as not every service sends one
await wait(500);
check('an unlock without a signal is found', states.at(-1) === false && states.at(-2) === true, states);

alias = '/';
announce();
await wait(200);
check('no default collection: nobody to ask', states.at(-1) === null, states);

await own('org.freedesktop.login1');
const sleepSignal = (sleeping: boolean): void => {
  conn.emit_signal(
    null,
    '/org/freedesktop/login1',
    'org.freedesktop.login1.Manager',
    'PrepareForSleep',
    new GLib.Variant('(b)', [sleeping]),
  );
};
sleepSignal(true);
await wait(150);
check('going to sleep nudges nothing', !nudges.includes('woke up'), nudges);
sleepSignal(false);
await wait(150);
const online = Gio.NetworkMonitor.get_default().get_network_available();
check('waking up nudges when there is a network', nudges.includes('woke up') === online, nudges);

stop();
lock.stop();
const before = nudges.length + states.length;
sleepSignal(false);
Gio.bus_unown_name(nameId);
await wait(200);
check('nothing is heard after the stop', nudges.length + states.length === before);

process.exit(failures === 0 ? 0 : 1);
