// The SMS backend against a fake ModemManager on a private session bus. The fake implements only
// what modem.gjs.ts calls (ObjectManager, Messaging.List/Create/Delete/Added, Sms.Send + properties),
// with the names and signatures of ModemManager's D-Bus API. Run under `dbus-run-session` (see the
// test:sms-dbus script); the unit suite has no bus by design. It never touches the real system bus.
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import { ModemUnusableError, SMS_ACCOUNT_ID, SmsBackend } from '@curlew/sms';
import { openModemManager, watchModemManager } from '../../../packages/sms/src/modem.gjs.ts';

const NAME = 'org.freedesktop.ModemManager1';
const ROOT = '/org/freedesktop/ModemManager1';
const MODEM = `${ROOT}/Modem/0`;
const MODEM_IFACE = `${NAME}.Modem`;
const MESSAGING = `${NAME}.Modem.Messaging`;
const SMS = `${NAME}.Sms`;

const XML = `<node>
  <interface name="org.freedesktop.DBus.ObjectManager">
    <method name="GetManagedObjects"><arg type="a{oa{sa{sv}}}" name="objects" direction="out"/></method>
  </interface>
  <interface name="${MESSAGING}">
    <method name="List"><arg type="ao" direction="out"/></method>
    <method name="Create"><arg type="a{sv}" direction="in"/><arg type="o" direction="out"/></method>
    <method name="Delete"><arg type="o" direction="in"/></method>
    <signal name="Added"><arg type="o"/><arg type="b"/></signal>
  </interface>
  <interface name="${SMS}">
    <method name="Send"/>
    <property name="State" type="u" access="read"/>
    <property name="PduType" type="u" access="read"/>
    <property name="Number" type="s" access="read"/>
    <property name="Text" type="s" access="read"/>
    <property name="Data" type="ay" access="read"/>
    <property name="Timestamp" type="s" access="read"/>
    <property name="MessageReference" type="u" access="read"/>
    <property name="DeliveryState" type="u" access="read"/>
  </interface>
</node>`;

const log = (...parts: unknown[]) => console.log(parts.map((p) => String(p)).join(' '));
let failures = 0;
const check = (name: string, ok: boolean): void => {
  log(ok ? 'ok  ' : 'FAIL', name);
  if (!ok) failures += 1;
};

interface FakeSms {
  state: number;
  pduType: number;
  number: string;
  text: string;
  data: number[];
  timestamp: string;
  messageReference?: number;
  deliveryState?: number;
}

async function main(): Promise<void> {
  const conn = Gio.bus_get_sync(Gio.BusType.SESSION, null);
  const node = Gio.DBusNodeInfo.new_for_xml(XML);
  const smsInfo = node.lookup_interface(SMS)!;
  const messages = new Map<string, FakeSms>();
  const sentTexts: Array<{ number: string; text: string }> = [];
  let next = 0;
  const add = (m: FakeSms): string => {
    const path = `${ROOT}/SMS/${next++}`;
    messages.set(path, m);
    conn.register_object(
      path,
      smsInfo,
      ((
        _c: unknown,
        _s: string,
        p: string,
        _i: string,
        method: string,
        _params: GLib.Variant,
        inv: Gio.DBusMethodInvocation,
      ) => {
        if (method === 'Send') {
          const m2 = messages.get(p)!;
          sentTexts.push({ number: m2.number, text: m2.text });
          // The network numbers what it accepted: TP-MR, one byte.
          m2.state = 5;
          m2.messageReference = 16 + sentTexts.length;
          inv.return_value(null);
        }
      }) as never,
      ((_c: unknown, _s: string, p: string, _i: string, prop: string) => {
        const m2 = messages.get(p);
        if (!m2) return null;
        switch (prop) {
          case 'State':
            return new GLib.Variant('u', m2.state);
          case 'PduType':
            return new GLib.Variant('u', m2.pduType);
          case 'Number':
            return new GLib.Variant('s', m2.number);
          case 'Text':
            return new GLib.Variant('s', m2.text);
          case 'Data':
            return new GLib.Variant('ay', Uint8Array.from(m2.data));
          case 'Timestamp':
            return new GLib.Variant('s', m2.timestamp);
          case 'MessageReference':
            return new GLib.Variant('u', m2.messageReference ?? 0);
          case 'DeliveryState':
            return new GLib.Variant('u', m2.deliveryState ?? 0x100);
        }
        return null;
      }) as never,
      null,
    );
    return path;
  };
  const deleted: string[] = [];
  // What GetManagedObjects answers; a test swaps it to re-probe the modem.
  let managed: Record<string, Record<string, Record<string, GLib.Variant>>> = {
    [MODEM]: { [MESSAGING]: {} },
  };

  conn.register_object(
    ROOT,
    node.lookup_interface('org.freedesktop.DBus.ObjectManager')!,
    ((
      _c: unknown,
      _s: string,
      _p: string,
      _i: string,
      _m: string,
      _params: GLib.Variant,
      inv: Gio.DBusMethodInvocation,
    ) => {
      inv.return_value(new GLib.Variant('(a{oa{sa{sv}}})', [managed]));
    }) as never,
    null,
    null,
  );
  conn.register_object(
    MODEM,
    node.lookup_interface(MESSAGING)!,
    ((
      _c: unknown,
      _s: string,
      _p: string,
      _i: string,
      method: string,
      params: GLib.Variant,
      inv: Gio.DBusMethodInvocation,
    ) => {
      if (method === 'List') {
        inv.return_value(new GLib.Variant('(ao)', [[...messages.keys()]]));
      } else if (method === 'Create') {
        const [props] = params.recursiveUnpack() as [Record<string, unknown>];
        const path = add({
          state: 1,
          pduType: 2,
          number: String(props.number),
          text: String(props.text),
          data: [],
          timestamp: '',
        });
        inv.return_value(new GLib.Variant('(o)', [path]));
      } else if (method === 'Delete') {
        const [path] = params.recursiveUnpack() as [string];
        messages.delete(path);
        deleted.push(path);
        inv.return_value(null);
      }
    }) as never,
    null,
    null,
  );
  const owned = Gio.bus_own_name_on_connection(conn, NAME, Gio.BusNameOwnerFlags.NONE, null, null);

  const held = add({
    state: 3,
    pduType: 1,
    number: '+49 000 0000001',
    text: 'hello',
    data: [],
    timestamp: '2026-11-08T01:02:03+01',
  });
  const partial = add({
    state: 2,
    pduType: 1,
    number: '+49 000 0000001',
    text: 'half',
    data: [],
    timestamp: '',
  });
  const mms = add({ state: 3, pduType: 1, number: '+49 000 0000002', text: '', data: [1, 2], timestamp: '' });

  const backend = new SmsBackend(
    { settings: {}, env: {}, secretsDir: '/nonexistent' },
    () => openModemManager(conn),
    (signal) => watchModemManager(signal, conn),
  );

  check('one account is listed', (await backend.listAccounts()).map((a) => a.id).join() === SMS_ACCOUNT_ID);

  const session = await backend.connect(SMS_ACCOUNT_ID, { mode: 'follow' });
  const first = (await session.nextBatch()) ?? [];
  const msg = first.find((e) => e.type === 'message');
  check('the stored text arrives', msg?.type === 'message' && msg.message.text === 'hello');
  check(
    'its time is read from the short offset',
    msg?.type === 'message' && msg.message.sentAt === '2026-11-08T00:02:03.000Z',
  );
  check('nothing is deleted before the next batch', deleted.length === 0);

  const second = session.nextBatch();
  // The Added signal of a text arriving over the air.
  const live = add({
    state: 3,
    pduType: 1,
    number: '+49 000 0000001',
    text: 'later',
    data: [],
    timestamp: '2026-11-08T01:05:00+01',
  });
  conn.emit_signal(null, MODEM, MESSAGING, 'Added', new GLib.Variant('(ob)', [live, true]));
  const batch = (await second) ?? [];
  check(
    'a live text arrives through the Added signal',
    batch.some((e) => e.type === 'message' && e.message.text === 'later'),
  );

  // The last part of the long text joins: ModemManager announces nothing new, it only changes the
  // State of the object the first part made.
  const fourth = session.nextBatch();
  const halfDone = messages.get(partial)!;
  halfDone.state = 3;
  halfDone.text = 'half and the rest';
  conn.emit_signal(
    null,
    partial,
    'org.freedesktop.DBus.Properties',
    'PropertiesChanged',
    new GLib.Variant('(sa{sv}as)', [SMS, { State: new GLib.Variant('u', 3) }, []]),
  );
  const joined = (await fourth) ?? [];
  check(
    'a long text arrives once its last part joins',
    joined.some((e) => e.type === 'message' && e.message.text === 'half and the rest'),
  );

  const third = session.nextBatch();
  await session.close();
  await third;
  check(
    'delivered texts were deleted',
    deleted.includes(held) && deleted.includes(live) && deleted.includes(partial),
  );
  check('an MMS notification stays', !deleted.includes(mms));

  const sender = await backend.openSender(SMS_ACCOUNT_ID, {
    account: SMS_ACCOUNT_ID,
    addresses: ['+490000000001'],
  });
  await sender.send({ to: '+49 000 0000001', text: 'on my way' });
  check(
    'a send hands the text to the modem',
    sentTexts.length === 1 && sentTexts[0].number === '+490000000001' && sentTexts[0].text === 'on my way',
  );
  // The MMS notification stays from before; the sent copy is created and deleted again.
  check('the sent copy is deleted afterwards', messages.size === 1);
  await sender.close();

  // A delivery report: the sender keeps the TP-MR the modem gave the text, the session
  // matches the status report to it — through a file, as two processes would.
  const secrets = GLib.dir_make_tmp('curlew-sms-dbus-XXXXXX');
  const reporting = new SmsBackend(
    { settings: {}, env: {}, secretsDir: secrets },
    () => openModemManager(conn),
    (signal) => watchModemManager(signal, conn),
  );
  const reportSender = await reporting.openSender(SMS_ACCOUNT_ID, {
    account: SMS_ACCOUNT_ID,
    addresses: ['+490000000001'],
  });
  const tracked = await reportSender.send({ to: '+49 000 0000001', text: 'are you there' });
  await reportSender.close();
  const watching = await reporting.connect(SMS_ACCOUNT_ID, { mode: 'follow' });
  const reportBatch = watching.nextBatch();
  const statusReport = add({
    state: 3,
    pduType: 3,
    number: '+490000000001',
    text: '',
    data: [],
    timestamp: '',
    messageReference: 18,
    deliveryState: 0,
  });
  conn.emit_signal(null, MODEM, MESSAGING, 'Added', new GLib.Variant('(ob)', [statusReport, true]));
  const reported = (await reportBatch) ?? [];
  check(
    'a status report marks the sent text delivered',
    reported.some(
      (e) =>
        e.type === 'peer-delivery' &&
        e.delivered &&
        e.remoteIds.join() === tracked.id &&
        e.chatRemoteId === '+490000000001',
    ),
  );
  const afterReport = watching.nextBatch();
  await watching.close();
  await afterReport;
  check('the status report is deleted', deleted.includes(statusReport));
  GLib.unlink(`${secrets}/sms-references.json`);
  GLib.rmdir(secrets);

  // ModemManager re-probes the modem (a SIM change): the old object loses its interfaces.
  const reprobed = await backend.connect(SMS_ACCOUNT_ID, { mode: 'follow' });
  const waiting = reprobed.nextBatch();
  conn.emit_signal(
    null,
    ROOT,
    'org.freedesktop.DBus.ObjectManager',
    'InterfacesRemoved',
    new GLib.Variant('(oas)', [MODEM, [MESSAGING, MODEM_IFACE]]),
  );
  check('a follow ends when the modem is removed', (await waiting) === null);
  check('and says why', (reprobed.outcome().error ?? '') !== '');
  await reprobed.close();

  // The new modem object has no SIM: no Messaging, and the Modem interface says why.
  managed = {
    [`${ROOT}/Modem/1`]: {
      [MODEM_IFACE]: { State: new GLib.Variant('i', -1), StateFailedReason: new GLib.Variant('u', 2) },
    },
  };
  let unusable: unknown = null;
  await openModemManager(conn).catch((err: unknown) => void (unusable = err));
  check('a modem without a SIM is reported with its reason', unusable instanceof ModemUnusableError);
  check('its account stays', (await backend.listAccounts()).map((a) => a.id).join() === SMS_ACCOUNT_ID);
  let refused = '';
  await backend
    .connect(SMS_ACCOUNT_ID, { mode: 'follow' })
    .catch((err: Error) => void (refused = err.message));
  check(
    'its connect fails with that reason',
    refused !== '' && refused === (unusable as Error | null)?.message,
  );

  // The SIM comes back (#627): the reconnect wait ends on the modem's own signals, not on a timer.
  const within = (hint: Promise<void>, ms = 1000): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ms);
      void hint.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  const properties = (changed: Record<string, GLib.Variant>): void => {
    conn.emit_signal(
      null,
      `${ROOT}/Modem/1`,
      'org.freedesktop.DBus.Properties',
      'PropertiesChanged',
      new GLib.Variant('(sa{sv}as)', [MODEM_IFACE, changed, []]),
    );
  };
  const quality = new AbortController();
  const qualityHint = backend.whenMayConnect(SMS_ACCOUNT_ID, quality.signal);
  properties({ SignalQuality: new GLib.Variant('(ub)', [60, true]) });
  check('a signal-quality tick is no hint', !(await within(qualityHint, 300)));
  properties({ State: new GLib.Variant('i', 8) });
  check('a modem state change is a hint', await within(qualityHint));

  const added = new AbortController();
  const addedHint = backend.whenMayConnect(SMS_ACCOUNT_ID, added.signal);
  conn.emit_signal(
    null,
    ROOT,
    'org.freedesktop.DBus.ObjectManager',
    'InterfacesAdded',
    new GLib.Variant('(oa{sa{sv}})', [`${ROOT}/Modem/2`, { [MESSAGING]: {} }]),
  );
  check('a modem that gains messaging is a hint', await within(addedHint));

  const stopped = new AbortController();
  const stoppedHint = backend.whenMayConnect(SMS_ACCOUNT_ID, stopped.signal);
  stopped.abort();
  properties({ State: new GLib.Variant('i', 8) });
  check('a watch that was stopped hears nothing', !(await within(stoppedHint, 300)));

  // ModemManager stops: its name goes, and every object with it.
  managed = { [MODEM]: { [MESSAGING]: {} } };
  const stopping = await backend.connect(SMS_ACCOUNT_ID, { mode: 'follow' });
  const idle = stopping.nextBatch();
  Gio.bus_unown_name(owned);
  check('a follow ends when ModemManager goes away', (await idle) === null);
  await stopping.close();

  const restart = new AbortController();
  const restartHint = backend.whenMayConnect(SMS_ACCOUNT_ID, restart.signal);
  const reowned = Gio.bus_own_name_on_connection(conn, NAME, Gio.BusNameOwnerFlags.NONE, null, null);
  check('ModemManager taking its name again is a hint', await within(restartHint));
  Gio.bus_unown_name(reowned);

  log(failures === 0 ? 'ALL OK' : `${failures} FAILED`);
  if (failures > 0) throw new Error('sms-dbus failed');
}

const done = main().then(
  () => undefined,
  (error) => {
    failures += 1;
    log('FAILED:', String(error));
  },
);
const loop = new GLib.MainLoop(null, false);
done.then(() => process.exit(failures === 0 ? 0 : 1));
loop.run();
