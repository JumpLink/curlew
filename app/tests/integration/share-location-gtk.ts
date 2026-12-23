/**
 * The dialog that shares the own position, with a made-up source. Run under `scripts/headless-run`
 * (needs a display): `gjsify run dist/share-location-gtk.gjs.mjs`.
 */

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import type { LocateHandlers } from '../../src/window/locate.ts';
import { openShareLocation } from '../../src/window/share-location.ts';
import type { Position } from '../../src/window/share-location-model.ts';

Adw.init();
let failed = 0;
const check = (got: unknown, wanted: unknown, what: string) => {
  const ok = JSON.stringify(got) === JSON.stringify(wanted);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};
const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => (resolve(), GLib.SOURCE_REMOVE));
  });
const find = <T extends Gtk.Widget>(root: Gtk.Widget, ok: (w: Gtk.Widget) => boolean): T | null => {
  if (ok(root)) return root as T;
  for (let child = root.get_first_child(); child; child = child.get_next_sibling()) {
    const hit = find<T>(child, ok);
    if (hit) return hit;
  }
  return null;
};
const button = (root: Gtk.Widget, label: string) =>
  find<Gtk.Button>(root, (w) => w instanceof Gtk.Button && w.get_label() === label);

const window = new Adw.Window({ defaultWidth: 380, defaultHeight: 640, content: new Gtk.Box() });
window.present();
const open = () => {
  const state = { handlers: null as LocateHandlers | null, stopped: 0, sent: [] as Position[] };
  const dialog = openShareLocation({
    parent: window,
    sendLabel: 'Send via Telegram',
    onSend: (position) => state.sent.push(position),
    source: (handlers) => {
      state.handlers = handlers;
      return () => state.stopped++;
    },
  });
  return { dialog, state };
};

const first = open();
await wait(400);
const send = button(first.dialog, 'Send via Telegram');
check(send?.get_sensitive(), false, 'nothing can be sent before there is a position');
first.state.handlers?.onPosition({ latitude: 52.5, longitude: 13.4, accuracy: 20, measuredAt: null });
first.state.handlers?.onPosition({ latitude: 53, longitude: 13.4, accuracy: 9000, measuredAt: null });
await wait(100);
const status = find<Adw.StatusPage>(first.dialog, (w) => w instanceof Adw.StatusPage);
check(status?.get_title(), '52.50000, 13.40000', 'the position is shown, a coarse one does not replace it');
check([send?.get_sensitive(), send?.get_mapped()], [true, true], 'it can be sent now');
const shot = GLib.getenv('CURLEW_SHOT_SECONDS');
if (shot) await wait(Number(shot) * 1000);
send?.emit('clicked');
await wait(400);
check(
  first.state.sent,
  [{ latitude: 52.5, longitude: 13.4, accuracy: 20, measuredAt: null }],
  'it was sent once',
);
check(first.state.stopped, 1, 'the source is off after sending');

const second = open();
await wait(400);
second.state.handlers?.onUnavailable();
await wait(100);
check(
  button(second.dialog, 'Send via Telegram')?.get_mapped(),
  false,
  'without a position there is no send button',
);
second.dialog.force_close();
await wait(400);
check(
  [second.state.sent.length, second.state.stopped],
  [0, 1],
  'closing sends nothing and turns the source off',
);

window.destroy();
console.log(failed === 0 ? 'share-location: all good' : `share-location: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
