/**
 * The composer's paste, against a real GTK text view and a real clipboard. Run under
 * `scripts/headless-run` (needs a display): `gjsify run dist/composer-paste-gtk.gjs.mjs`.
 *
 * Checks what the pure tests cannot: GTK's `paste-clipboard` ends in an attachment, the entry's menu
 * action does the same, a picture next to text stays a text paste, two pictures in one second keep
 * both, a Send waits for a picture still being read, and the tile shows a thumbnail.
 */

import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { createComposerFiles } from '../../src/window/composer-files.ts';

// The pasted files go below the cache directory; point it at a scratch one before the first paste.
process.env.XDG_DATA_HOME = mkdtempSync(join(tmpdir(), 'curlew-paste-'));
process.env.XDG_CACHE_HOME = process.env.XDG_DATA_HOME;

Adw.init();
const loop = GLib.MainLoop.new(null, false);

const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
  if (!ok) failures.push(what);
};

/** Runs the main loop until `done` holds or the time is up. */
const until = (done: () => boolean, ms = 4000): Promise<boolean> =>
  new Promise((resolve) => {
    const started = GLib.get_monotonic_time();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
      if (done()) {
        resolve(true);
        return GLib.SOURCE_REMOVE;
      }
      if ((GLib.get_monotonic_time() - started) / 1000 > ms) {
        resolve(false);
        return GLib.SOURCE_REMOVE;
      }
      return GLib.SOURCE_CONTINUE;
    });
  });

const picture = (): Gdk.Texture => {
  const width = 640;
  const height = 360;
  const pixels = new Uint8Array(width * height * 4).fill(180);
  return Gdk.MemoryTexture.new(width, height, Gdk.MemoryFormat.R8G8B8A8, GLib.Bytes.new(pixels), width * 4);
};

const hasPicture = (widget: Gtk.Widget): boolean => {
  if (widget instanceof Gtk.Picture && widget.get_paintable() !== null) return true;
  for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) if (hasPicture(c)) return true;
  return false;
};

const toasts: string[] = [];
const window = new Adw.Window({ defaultWidth: 360, defaultHeight: 400 });
const column = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL });
const view = new Gtk.TextView();
const files = createComposerFiles({
  parent: () => window,
  toast: (text) => toasts.push(text),
  onChange: () => {},
  dropOn: column,
  pasteInto: view,
  onLocation: () => {},
  onOpen: () => {},
});
column.append(files.strip);
column.append(view);
window.set_content(column);
window.present();
view.grab_focus();
files.setAttachable(true);

const clipboard = view.get_clipboard();
const paste = () => view.emit('paste-clipboard');

const main = async () => {
  // 1. A picture alone, through GTK's own paste signal.
  clipboard.set_content(Gdk.ContentProvider.new_for_value(picture()));
  paste();
  check(await until(() => files.files().length === 1), 'a picture on the clipboard becomes an attachment');
  const first = files.files()[0]!;
  check(first.temporary && first.name.endsWith('.png'), 'it is a temporary PNG');
  check(
    existsSync(first.path) && readFileSync(first.path).subarray(1, 4).toString() === 'PNG',
    'the file is a PNG',
  );
  check(first.size > 0, 'it has a size');
  check(await until(() => hasPicture(files.strip)), 'the tile shows a thumbnail');

  // 2. The menu's action, a second picture within the same second.
  clipboard.set_content(Gdk.ContentProvider.new_for_value(picture()));
  view.activate_action('composer.paste-image', null);
  check(await until(() => files.files().length === 2), 'the menu action attaches the picture too');
  check(files.files()[0]!.path !== files.files()[1]!.path, 'two pictures in one second keep both');

  // 3. A picture next to text is a text paste.
  const both = Gdk.ContentProvider.new_union([
    Gdk.ContentProvider.new_for_value('some text'),
    Gdk.ContentProvider.new_for_value(picture()),
  ]);
  clipboard.set_content(both);
  paste();
  await until(() => false, 400);
  check(files.files().length === 2, 'a picture next to text is left to the text paste');

  // 4. A Send during a slow read waits and takes the picture along.
  clipboard.set_content(Gdk.ContentProvider.new_for_value(picture()));
  paste();
  let seen = -1;
  files.afterReading(() => {
    seen = files.files().length;
  });
  check(await until(() => seen !== -1), 'a Send during a read goes on once the read ended');
  check(seen === 3, 'and it finds the picture attached');

  // 5. Nothing to wait for: it goes at once.
  let at = false;
  files.afterReading(() => {
    at = true;
  });
  check(at, 'a Send with nothing being read goes at once');

  // 5b. Another program offers the picture as PNG bytes: they are streamed to the file unchanged.
  const png = picture().save_to_png_bytes();
  clipboard.set_content(Gdk.ContentProvider.new_for_bytes('image/png', png));
  const before = files.files().length;
  paste();
  check(await until(() => files.files().length === before + 1), 'a picture offered as PNG bytes is attached');
  const streamed = files.files()[files.files().length - 1]!;
  check(
    readFileSync(streamed.path).equals(Buffer.from(png.toArray())),
    'and its file holds those bytes as they were',
  );

  // 6. Clearing the draft deletes the pasted files.
  const paths = files.files().map((f) => f.path);
  files.clear();
  check(
    paths.every((p) => !existsSync(p)),
    'clearing deletes the pasted pictures',
  );

  // 7. Off when the carrier cannot attach.
  files.setAttachable(false);
  clipboard.set_content(Gdk.ContentProvider.new_for_value(picture()));
  paste();
  await until(() => false, 400);
  check(files.files().length === 0, 'a carrier that cannot attach takes nothing');
  check(toasts.length === 0, 'and says nothing about it');
};

main()
  .catch((error: unknown) => {
    console.log(`FAIL ${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`);
    failures.push('threw');
  })
  .then(() => {
    console.log(
      failures.length === 0
        ? 'composer-paste-gtk: all good'
        : `composer-paste-gtk: ${failures.length} failed`,
    );
    loop.quit();
    window.destroy();
    process.exitCode = failures.length === 0 ? 0 : 1;
  });
loop.run();
process.exit(process.exitCode ?? 1);
