/**
 * The files picked for a message, inside the real conversation view. Run under
 * `scripts/headless-run` (needs a display): `gjsify run dist/composer-tiles-gtk.gjs.mjs`.
 *
 * Checks what the pure tests cannot: every tile is on the screen in its full size at the width of a
 * phone and of a desktop, its remove button is there and works, more files join the ones already
 * picked, a picture opens large, and a photo that was taken upright stands upright.
 *
 * `CURLEW_SHOTS=<dir>` also saves a picture of each state there.
 */

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Graphene from 'gi://Graphene?version=1.0';
import Gtk from 'gi://Gtk?version=4.0';

import { NO_THREAD_CAPABILITIES } from '@curlew/protocol';

import type { ListEntry } from '../../src/window/conversation-list-model.ts';

// Nothing here may read the person's own settings.
const scratch = mkdtempSync(join(tmpdir(), 'curlew-tiles-'));
for (const name of ['XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME']) process.env[name] = scratch;

const { createConversationView } = await import('../../src/window/conversation-view.ts');
const { createDrafts } = await import('../../src/window/draft-model.ts');
const { installSurfaces } = await import('../../src/window/appearance.ts');
const { loadTexture } = await import('../../src/window/attachment-store.ts');
const { TILE_SIZE } = await import('../../src/window/composer-file-tile.ts');

Adw.init();
installSurfaces();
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
const until = async (done: () => boolean, ms = 4000): Promise<boolean> => {
  for (let spent = 0; spent < ms; spent += 20) {
    if (done()) return true;
    await wait(20);
  }
  return done();
};

/** A picture of its own colours, so one sees which tile is which. */
const paint = (name: string, width: number, height: number, hue: number): string => {
  const pixels = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 3;
      const ring = Math.hypot(x - width / 2, y - height / 2) < Math.min(width, height) / 4 ? 70 : 0;
      pixels[at] = Math.min(255, ((hue * 67) % 160) + (x / width) * 60 + ring);
      pixels[at + 1] = Math.min(255, ((hue * 131) % 160) + (y / height) * 60 + ring);
      pixels[at + 2] = Math.min(255, ((hue * 29) % 160) + 40 + ring);
    }
  }
  const pixbuf = GdkPixbuf.Pixbuf.new_from_bytes(
    GLib.Bytes.new(pixels),
    GdkPixbuf.Colorspace.RGB,
    false,
    8,
    width,
    height,
    width * 3,
  );
  const path = join(scratch, name);
  pixbuf.savev(path, name.endsWith('.jpg') ? 'jpeg' : 'png', [], []);
  return path;
};

const row = {
  id: 'ben',
  conversationIds: ['ben'],
  backend: 'telegram',
  accountId: 'telegram-1',
  kind: 'direct',
  title: 'Ben',
  target: 'to-ben',
  members: [],
  personIds: [],
  pin: null,
  unread: 0,
  lastMessageAt: null,
  classification: 'conversational',
  emailChat: false,
  favourite: false,
  muted: false,
} as unknown as ListEntry;

const opened: { name: string | null; path: string | undefined; album: number }[] = [];
let descriptions = false;
const shown: (string | null | undefined)[] = [];
const never = () => Promise.reject(new Error('not used here'));
const view = createConversationView(
  () => new Promise(() => {}),
  () => ({ ...NO_THREAD_CAPABILITIES, attachments: true, descriptions }),
  never,
  never,
  never,
  () => [],
  () => [],
  (source, _kind, album) => {
    opened.push({ name: source.info.filename, path: source.info.localPath, album: album?.length ?? 0 });
    shown.push(source.info.description);
  },
  () => {},
  () => {},
  { nameOf: () => null, open: () => {} },
  createDrafts(
    new Map(),
    () => {},
    () => {},
  ),
);
const window = new Adw.Window({ defaultWidth: 360, defaultHeight: 700 });
const nav = new Adw.NavigationView();
nav.add(view.page);
window.set_content(nav);
window.present();

const all = (match: (w: Gtk.Widget) => boolean, from: Gtk.Widget = window): Gtk.Widget[] => {
  const found = match(from) ? [from] : [];
  for (let c = from.get_first_child(); c; c = c.get_next_sibling()) found.push(...all(match, c));
  return found;
};
const withClass = (name: string) => all((w) => w.has_css_class(name) && w.get_mapped());
const tiles = () => withClass('curlew-tile');
const removers = () => withClass('curlew-tile-remove') as Gtk.Button[];
const adder = () => withClass('curlew-tile-add')[0];
const entry = () => all((w) => w instanceof Gtk.TextView && w.editable)[0] as Gtk.TextView;
const decoded = () =>
  tiles().filter((t) => all((w) => w instanceof Gtk.Picture && w.get_paintable() !== null, t).length > 0)
    .length;
/** Whether the widget lies inside the scrolled strip with its whole width. */
const inside = (widget: Gtk.Widget): boolean => {
  const strip = widget.get_ancestor(Gtk.ScrolledWindow.$gtype)!;
  const [ok, box] = widget.compute_bounds(strip);
  return ok && box.get_x() >= 0 && box.get_x() + box.get_width() <= strip.get_width();
};
const strip = () => adder()!.get_ancestor(Gtk.ScrolledWindow.$gtype) as Gtk.ScrolledWindow;

const attach = (paths: string[]) => {
  // The way a file manager offers copied files.
  const uris = paths.map((p) => `${Gio.File.new_for_path(p).get_uri()}\r\n`).join('');
  const bytes = GLib.Bytes.new(new TextEncoder().encode(uris));
  entry().get_clipboard().set_content(Gdk.ContentProvider.new_for_bytes('text/uri-list', bytes));
  entry().emit('paste-clipboard');
};

const shoot = (name: string) => {
  const dir = process.env.CURLEW_SHOTS;
  if (!dir) return;
  const paintable = Gtk.WidgetPaintable.new(window);
  const snapshot = Gtk.Snapshot.new();
  const [width, height] = [window.get_width(), window.get_height()];
  paintable.snapshot(snapshot, width, height);
  const node = snapshot.to_node();
  const area = new Graphene.Rect().init(0, 0, width, height);
  if (node)
    window
      .get_renderer()
      ?.render_texture(node, area)
      .save_to_png(join(dir, `${name}.png`));
};

const main = async () => {
  view.show(row, [], new Map());
  await wait(300);
  entry().grab_focus();

  // 1. One picture: the bug was a strip 50 px wide with the name and the remove button cut off.
  attach([paint('lake.png', 640, 360, 1)]);
  check(await until(() => decoded() === 1), true, 'a picture shows in its tile');
  await wait(200);
  check([tiles()[0]!.get_width(), tiles()[0]!.get_height()], [TILE_SIZE, TILE_SIZE], 'the tile is square');
  check([removers().length, inside(removers()[0]!)], [1, true], 'its remove button is on the screen');
  check(inside(adder()!), true, 'so is the tile that adds more');
  shoot('phone-1');

  // 2. More join it.
  writeFileSync(
    join(scratch, 'A rather long name of an offer for the workshop.pdf'),
    '%PDF-1.4'.repeat(9000),
  );
  attach([
    paint('tall.png', 300, 900, 2),
    paint('wide.jpg', 1600, 300, 3),
    join(scratch, 'A rather long name of an offer for the workshop.pdf'),
  ]);
  check(await until(() => tiles().length === 4 && decoded() === 3), true, 'three more files join the first');
  await wait(200);
  check(tiles().every(inside) && removers().every(inside), true, 'nothing is cut off at 360 px');
  check(
    tiles().map((t) => t.get_height()),
    [TILE_SIZE, TILE_SIZE, TILE_SIZE, TILE_SIZE],
    'every tile has the same height',
  );
  check(window.get_focus() === entry(), true, 'the entry keeps the focus');
  shoot('phone-4');

  // 3. A click opens the picture large, with the other pictures beside it.
  (tiles()[1] as Gtk.Button).emit('clicked');
  check(
    opened,
    [{ name: 'tall.png', path: join(scratch, 'tall.png'), album: 3 }],
    'a click opens the picture',
  );

  // 4. Removing one leaves the others as they are.
  const kept = tiles()[2];
  removers()[1]!.emit('clicked');
  await wait(100);
  check([tiles().length, tiles()[1] === kept], [3, true], 'the button removes its own file only');

  // 5. With the keyboard the focus goes to the neighbour.
  tiles()[0]!.grab_focus();
  removers()[0]!.emit('clicked');
  await wait(100);
  check(window.get_focus()?.is_ancestor(tiles()[0]!.get_parent()!), true, 'the focus moves to the next tile');

  // 6. Something named like a picture that is none becomes a card and can go too.
  writeFileSync(join(scratch, 'broken.png'), 'no picture');
  attach([join(scratch, 'broken.png')]);
  check(
    await until(() => tiles().filter((t) => !(t instanceof Gtk.Button)).length === 2),
    true,
    'a broken one is a card',
  );

  // 7. Ten files: the limit, no more adding, and the strip shows the newest.
  attach([4, 5, 6, 7, 8, 9, 10].map((n) => paint(`photo-${n}.png`, 400, 300, n)));
  check(await until(() => tiles().length === 10 && decoded() === 8), true, 'ten files fit');
  await wait(300);
  check(adder(), undefined, 'at the limit the add tile goes');
  const scroller = tiles()[0]!.get_ancestor(Gtk.ScrolledWindow.$gtype) as Gtk.ScrolledWindow;
  const newest = tiles()[9]!.compute_bounds(scroller)[1];
  check(
    [newest.get_y() > 0, newest.get_y() + TILE_SIZE <= scroller.get_height()],
    [true, true],
    'the newest is in sight',
  );
  check(scroller.get_height() <= 240, true, 'the strip leaves the chat its room');
  shoot('phone-10');

  // 8. The same on a desktop: one glance.
  window.set_default_size(1090, 700);
  await wait(600);
  check([window.get_width(), tiles().every(inside)], [1090, true], 'a desktop window shows them all');
  shoot('desktop-10');
  while (tiles().length > 3) {
    removers()[1]!.emit('clicked');
    await wait(20);
  }
  await wait(200);
  check(strip().get_height(), TILE_SIZE + 16, 'a single row is as high as a tile');
  shoot('desktop-3');
  Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.FORCE_DARK);
  await wait(400);
  shoot('desktop-3-dark');
  while (removers().length > 0) {
    removers()[0]!.emit('clicked');
    await wait(20);
  }
  check([tiles().length, adder()], [0, undefined], 'without files the strip is gone');

  check(withClass('curlew-tile-alt').length, 0, 'a network without descriptions offers none');

  // 9. On one that carries them, every picture can be described.
  descriptions = true;
  Adw.StyleManager.get_default().set_color_scheme(Adw.ColorScheme.FORCE_LIGHT);
  window.set_default_size(360, 700);
  view.show({ ...row, id: 'cora', conversationIds: ['cora'] }, [], new Map());
  view.show(row, [], new Map());
  attach([paint('lake.png', 640, 360, 1), paint('tall.png', 300, 900, 2)]);
  await until(() => decoded() === 2);
  await wait(400);
  const alts = () => withClass('curlew-tile-alt') as Gtk.Button[];
  check([alts().length, alts().every(inside)], [2, true], 'each picture can be described');
  alts()[0]!.emit('clicked');
  await wait(400);
  const texts = () => all((w) => w instanceof Gtk.TextView && w.editable && w.get_mapped()) as Gtk.TextView[];
  const words = texts().find((t) => t !== entry())!;
  check(window.get_focus() === words, true, 'one can write at once');
  words.get_buffer().set_text('A lake at dawn\n', -1);
  await wait(200);
  shoot('phone-describe');
  const press = (label: string) =>
    (all((w) => w instanceof Gtk.Button && w.get_label() === label && w.get_mapped())[0] as Gtk.Button).emit(
      'clicked',
    );
  press('Save');
  await wait(400);
  check(
    alts().map((b) => b.get_tooltip_text()),
    ['A lake at dawn', 'Describe tall.png'],
    'the tile knows it',
  );
  shoot('phone-described');
  (tiles()[0] as Gtk.Button).emit('clicked');
  check(shown.at(-1), 'A lake at dawn', 'the large picture comes with it');
  alts()[0]!.emit('clicked');
  await wait(400);
  texts()
    .find((t) => t !== entry())!
    .get_buffer()
    .set_text('', -1);
  press('Save');
  await wait(400);
  check(alts()[0]!.get_tooltip_text(), 'Describe lake.png', 'an empty one takes it back');

  // 10. A phone photo is stored lying down with a note how to turn it (EXIF orientation 6).
  const lying = readFileSync(paint('photo.jpg', 400, 200, 5));
  const note = Buffer.from(
    'ffe1002245786966000049492a00080000000100120103000100000006000000' + '00000000',
    'hex',
  );
  const upright = join(scratch, 'upright.jpg');
  writeFileSync(upright, Buffer.concat([lying.subarray(0, 2), note, lying.subarray(2)]));
  const texture = await loadTexture(upright);
  check([texture.get_width(), texture.get_height()], [200, 400], 'an upright photo stands upright');
};

// No main loop of its own: after a top-level `await` GJS runs one, and a nested one would stop promises.
try {
  await main();
} catch (error) {
  console.log(`FAIL ${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`);
  failed++;
}
console.log(failed === 0 ? 'composer-tiles-gtk: all good' : `composer-tiles-gtk: ${failed} failed`);
window.destroy();
process.exit(failed === 0 ? 0 : 1);
