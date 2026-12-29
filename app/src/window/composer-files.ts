/**
 * The files of a message being written: a paperclip button, a strip of removable tiles above the
 * entry, and the two other ways a file arrives — dropped on the pane and pasted (a copied picture
 * or a file copied in the file manager).
 */

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import GObject from 'gi://GObject?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { _, fmt, errorMessage } from '@curlew/protocol';
import { ensurePrivateDir, previewsDir } from '@curlew/store';

import { loadTexture } from './attachment-store.ts';
import { askDescription } from './composer-description.ts';
import { addTile, fileCard, pictureTile, TILE_GAP, TILE_SIZE, type FileTile } from './composer-file-tile.ts';
import {
  isImageName,
  MAX_PICKED_FILES,
  mergePicked,
  pastedImageName,
  PASTE_HOLD_MS,
  pasteKind,
  ReadGate,
  type ClipboardHolds,
  type PickedFile,
} from './composer-files-model.ts';
import { attachLabel } from './share-location-model.ts';

/** What another program offers a picture as; a texture of this program is a subtype GDK does not match by type. */
const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff'];

/** Two rows and a glimpse of the third; from there on the strip scrolls and the chat keeps its room. */
const STRIP_MAX_HEIGHT = 2 * (TILE_SIZE + TILE_GAP) + TILE_GAP + 28;
/** The box a picture is decoded into: cropped to the square, a 16:9 one is still sharp at double scale. */
const THUMB_BOX = { width: TILE_SIZE * 4, height: TILE_SIZE * 4 };

export interface ComposerFilesOptions {
  /** The window the file dialog belongs to. */
  parent(): Gtk.Window | null;
  toast(text: string): void;
  /** The list of files changed: the send button may now be allowed or not. */
  onChange(): void;
  /** Files may be dropped here. */
  dropOn: Gtk.Widget;
  /** Pasting into this entry may bring a file or a picture. */
  pasteInto: Gtk.TextView;
  /** The person chose to share where they are; offered while `setAttachable` says so. */
  onLocation(): void;
  /** The person wants to see one of the `pictures` they picked. */
  onOpen(picture: PickedFile, pictures: readonly PickedFile[]): void;
}

export interface ComposerFiles {
  /** The paperclip. */
  button: Gtk.Button;
  /**
   * Runs `proceed` now, or once a picture that is still being read has been attached, so a Send
   * pressed in between takes it along. The wait is bounded; the message then goes without it.
   */
  afterReading(proceed: () => void): void;
  /** The tiles; hidden while the list is empty. */
  strip: Gtk.Widget;
  files(): PickedFile[];
  /** Empties the list; the pasted pictures it made are deleted. */
  clear(): void;
  /**
   * Empties the list and hands the files over, deleting nothing (ADR 0021 §5): a send that is
   * still reading them keeps them, and the caller owns the temporary ones from here on — it must
   * pass them to {@link ComposerFiles.dispose} once that send has settled.
   */
  release(): PickedFile[];
  /** Deletes the pasted pictures among files taken over by `release`; a picked file is left alone. */
  dispose(files: readonly PickedFile[]): void;
  /**
   * False for a carrier that cannot attach: the paperclip goes and so does everything picked.
   * `location` offers the own position beside or instead of files. `fileLabel` names the entry for
   * files, with the network when another one would carry them.
   * Returns how many files that dropped, so the caller can say so.
   */
  setAttachable(on: boolean, location?: boolean, fileLabel?: string): number;
  /** Whether the network that takes the files carries a description of each. */
  setDescribable(on: boolean): void;
  /** Adds a file the app made itself (a recorded voice note); the paperclip's own rules do not apply. */
  addRecorded(file: PickedFile): void;
}

const dismissed = (err: unknown): boolean =>
  err instanceof GLib.Error && err.matches(Gtk.DialogError, Gtk.DialogError.DISMISSED);

export function createComposerFiles(options: ComposerFilesOptions): ComposerFiles {
  let picked: PickedFile[] = [];
  let attachable = false;
  let describable = false;
  const gate = new ReadGate();
  let hold = 0;
  const stopHold = () => {
    if (hold !== 0) GLib.source_remove(hold);
    hold = 0;
  };
  // The tile of each picked file, by path; kept while the file is there, so nothing flickers or loses the focus.
  const tiles = new Map<string, FileTile>();
  // Named like a picture, but it does not decode: shown as a card.
  const undecodable = new Set<string>();
  // The decoded pictures on the tiles, for the dialog that describes one.
  const textures = new Map<string, Gdk.Texture>();

  const button = new Gtk.Button({
    iconName: 'mail-attachment-symbolic',
    tooltipText: _('Attach a file'),
    visible: false,
  });
  button.add_css_class('circular');
  button.add_css_class('flat');

  const wrap = new Adw.WrapBox({
    childSpacing: TILE_GAP,
    lineSpacing: TILE_GAP,
    marginStart: TILE_GAP,
    marginEnd: TILE_GAP,
    marginTop: TILE_GAP,
    marginBottom: TILE_GAP,
  });
  const more = addTile(() => pickFiles());
  wrap.append(more);
  const scroller = new Gtk.ScrolledWindow({
    hscrollbarPolicy: Gtk.PolicyType.NEVER,
    vscrollbarPolicy: Gtk.PolicyType.AUTOMATIC,
    propagateNaturalHeight: true,
    // Squeezed by a keyboard on a low screen, one row stays whole.
    minContentHeight: TILE_SIZE + 2 * TILE_GAP,
    maxContentHeight: STRIP_MAX_HEIGHT,
    hexpand: true,
    visible: false,
    child: wrap,
  });
  // What was just added stands at the end; the strip follows it there.
  let follow = false;
  const position = scroller.get_vadjustment();
  position.connect('changed', () => {
    if (!follow) return;
    follow = false;
    // This comes from inside the layout, which would drop the new position.
    GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
      position.set_value(position.get_upper() - position.get_page_size());
      return GLib.SOURCE_REMOVE;
    });
  });

  const forget = (file: PickedFile) => {
    undecodable.delete(file.path);
  };

  const discard = (file: PickedFile) => {
    forget(file);
    if (file.temporary) rmSync(file.path, { force: true });
  };

  const showsPicture = (file: PickedFile) => isImageName(file.name) && !undecodable.has(file.path);

  const remove = (file: PickedFile) => {
    const at = picked.indexOf(file);
    if (at < 0) return;
    const focus = options.parent()?.get_focus() ?? null;
    const focused = focus !== null && focus.is_ancestor(tiles.get(file.path)!.widget);
    follow = false;
    picked = picked.filter((f) => f !== file);
    discard(file);
    render();
    options.onChange();
    if (!focused) return;
    // With the keyboard one goes on to the neighbour, and back to the text after the last one.
    const neighbour = picked[Math.min(at, picked.length - 1)];
    if (neighbour) tiles.get(neighbour.path)!.widget.child_focus(Gtk.DirectionType.TAB_FORWARD);
    else options.pasteInto.grab_focus();
  };

  const describeFile = (file: PickedFile) => {
    askDescription(options.parent(), file, textures.get(file.path) ?? null, (words) => {
      if (words === '') delete file.description;
      else file.description = words;
      tiles.get(file.path)?.setDescribed(describable, file.description);
    });
  };

  const tileOf = (file: PickedFile): FileTile => {
    const actions = {
      describe: () => describeFile(file),
      remove: () => remove(file),
      open: () => options.onOpen(file, picked.filter(showsPicture)),
    };
    if (!showsPicture(file)) return fileCard(file, actions);
    const tile = pictureTile(file, actions);
    void loadTexture(file.path, THUMB_BOX).then(
      (texture) => {
        tile.setTexture(texture);
        if (tiles.get(file.path) === tile) textures.set(file.path, texture);
      },
      () => {
        // The tile may be gone by now, or another one stand for the same path.
        if (tiles.get(file.path) !== tile) return;
        undecodable.add(file.path);
        wrap.remove(tile.widget);
        tiles.delete(file.path);
        render();
      },
    );
    return tile;
  };

  const render = () => {
    for (const [path, tile] of tiles) {
      if (picked.some((f) => f.path === path)) continue;
      wrap.remove(tile.widget);
      tiles.delete(path);
      textures.delete(path);
    }
    let before: Gtk.Widget | null = null;
    for (const file of picked) {
      let tile = tiles.get(file.path);
      if (!tile) {
        tile = tileOf(file);
        tile.setDescribed(describable, file.description);
        tiles.set(file.path, tile);
        wrap.insert_child_after(tile.widget, before);
      }
      before = tile.widget;
    }
    // A voice note goes alone.
    more.set_visible(
      attachable && picked.length < MAX_PICKED_FILES && !picked.some((f) => f.voiceMs !== undefined),
    );
    scroller.set_visible(picked.length > 0);
  };

  const add = (incoming: PickedFile[]) => {
    if (!attachable || incoming.length === 0) return;
    const { files, skipped } = mergePicked(picked, incoming);
    follow = files.length > picked.length;
    picked = files;
    render();
    options.onChange();
    if (skipped > 0) {
      options.toast(fmt(_('At most {max} files per message'), { max: MAX_PICKED_FILES }));
    }
  };

  // A path and its size from a Gio.File; a folder or a file with no local path is told to the person.
  const describe = (file: Gio.File): PickedFile | null => {
    const path = file.get_path();
    const name = file.get_basename() ?? '';
    try {
      const info = file.query_info('standard::type,standard::size', Gio.FileQueryInfoFlags.NONE, null);
      if (path === null || info.get_file_type() !== Gio.FileType.REGULAR) throw new Error('not a file');
      return { path, name, size: info.get_size(), temporary: false };
    } catch {
      options.toast(fmt(_('{file} is not a file that can be attached'), { file: name }));
      return null;
    }
  };

  const addFiles = (files: Gio.File[]) => add(files.map(describe).filter((f): f is PickedFile => f !== null));

  const pickFiles = () => {
    const dialog = new Gtk.FileDialog({ title: _('Attach files') });
    dialog.open_multiple(options.parent(), null, (_source, result) => {
      try {
        const model = dialog.open_multiple_finish(result);
        const files: Gio.File[] = [];
        for (let i = 0; i < (model?.get_n_items() ?? 0); i++) files.push(model!.get_item(i) as Gio.File);
        addFiles(files);
      } catch (err) {
        if (!dismissed(err)) options.toast(errorMessage(err));
      }
    });
  };

  // One thing to add: the button does it. Two: it opens a menu.
  let place = false;
  let fileEntry = '';
  const attach = new Gio.SimpleActionGroup();
  for (const [name, run] of [
    ['file', pickFiles],
    ['location', options.onLocation],
  ] as const) {
    const action = new Gio.SimpleAction({ name });
    action.connect('activate', () => run());
    attach.add_action(action);
  }
  button.insert_action_group('attach', attach);
  let menu: Gtk.PopoverMenu | null = null;
  button.connect('clicked', () => {
    if (!place) return pickFiles();
    if (!attachable) return options.onLocation();
    const model = new Gio.Menu();
    model.append(fileEntry, 'attach.file');
    model.append(_('Your location'), 'attach.location');
    if (menu) menu.set_menu_model(model);
    else {
      menu = Gtk.PopoverMenu.new_from_model(model);
      menu.set_position(Gtk.PositionType.TOP);
      menu.set_parent(button);
    }
    menu.popup();
  });
  button.connect('destroy', () => menu?.unparent());

  const drop = new Gtk.DropTarget({ actions: Gdk.DragAction.COPY });
  drop.set_gtypes([Gdk.FileList.$gtype]);
  drop.connect('drop', (_target, value: GObject.Value | Gdk.FileList) => {
    if (!attachable) return false;
    addFiles((value as Gdk.FileList).get_files());
    return true;
  });
  options.dropOn.add_controller(drop);

  const clipboard = options.pasteInto.get_clipboard();

  // A picture copied inside this program is a texture subtype (a memory texture), which GDK does not
  // match by type; so every offered type is asked whether it is a texture.
  const holdsPicture = (formats: Gdk.ContentFormats): boolean =>
    (formats.get_gtypes() ?? []).some((t) => GObject.type_is_a(t, Gdk.Texture.$gtype)) ||
    IMAGE_MIME_TYPES.some((t) => formats.contain_mime_type(t));

  const holds = (): ClipboardHolds => {
    const formats = clipboard.get_formats();
    return {
      files: formats.contain_gtype(Gdk.FileList.$gtype),
      picture: holdsPicture(formats),
      text: formats.contain_gtype(GObject.TYPE_STRING),
    };
  };

  // A paste under way also wants a place: a held Ctrl+V does not start a read per repeat.
  const hasRoom = (): boolean => {
    if (picked.length + gate.pending < MAX_PICKED_FILES) return true;
    options.toast(fmt(_('At most {max} files per message'), { max: MAX_PICKED_FILES }));
    return false;
  };

  /**
   * One clipboard read, counted so a Send waits for it. `made` is the file the read produced; it
   * is attached only while its message is still the one being written, else deleted.
   */
  const finishRead = (ticket: number, made: PickedFile | null, failure: unknown = null) => {
    const current = gate.end(ticket, () => {
      if (made) add([{ ...made, temporary: true }]);
    });
    if (made && !(current && attachable)) rmSync(made.path, { force: true });
    if (current && failure !== null) options.toast(errorMessage(failure));
    if (!gate.holding) stopHold();
  };

  const pastedPath = () => {
    const dir = join(previewsDir(), 'pasted');
    ensurePrivateDir(dir);
    // Two pictures in one second get different names; the list keeps a path only once.
    const stem = pastedImageName(new Date()).replace(/\.png$/, '');
    let name = `${stem}.png`;
    for (let n = 2; existsSync(join(dir, name)) || picked.some((f) => f.name === name); n++) {
      name = `${stem}-${n}.png`;
    }
    return { path: join(dir, name), name };
  };

  const sizeOf = (path: string) =>
    Gio.File.new_for_path(path).query_info('standard::size', 0, null).get_size();

  // The clipboard's own PNG goes to the file as it is, as a stream: nothing is decoded or encoded
  // on the main loop, so a screenshot of a large screen does not stall the window.
  const pastePng = (ticket: number) => {
    let target: { path: string; name: string };
    try {
      target = pastedPath();
    } catch (err) {
      finishRead(ticket, null, err);
      return;
    }
    const fail = (err: unknown) => {
      rmSync(target.path, { force: true });
      finishRead(ticket, null, err);
    };
    clipboard.read_async(['image/png'], GLib.PRIORITY_DEFAULT, null, (_s, res) => {
      try {
        const [stream] = clipboard.read_finish(res);
        if (!stream) throw new Error(_('The picture could not be read'));
        const out = Gio.File.new_for_path(target.path).replace(
          null,
          false,
          Gio.FileCreateFlags.PRIVATE,
          null,
        );
        out.splice_async(
          stream,
          Gio.OutputStreamSpliceFlags.CLOSE_SOURCE | Gio.OutputStreamSpliceFlags.CLOSE_TARGET,
          GLib.PRIORITY_DEFAULT,
          null,
          (_o, done) => {
            try {
              if (out.splice_finish(done) <= 0) throw new Error(_('The picture could not be read'));
              finishRead(ticket, { ...target, size: sizeOf(target.path), temporary: true });
            } catch (err) {
              fail(err);
            }
          },
        );
      } catch (err) {
        fail(err);
      }
    });
  };

  // Another format of a picture: decoded by GDK, then saved. The save is synchronous.
  const pasteTexture = (ticket: number) => {
    clipboard.read_texture_async(null, (_s, res) => {
      try {
        const texture = clipboard.read_texture_finish(res);
        if (!texture) throw new Error(_('The picture could not be read'));
        const target = pastedPath();
        if (!texture.save_to_png(target.path)) throw new Error(_('The picture could not be saved'));
        finishRead(ticket, { ...target, size: sizeOf(target.path), temporary: true });
      } catch (err) {
        finishRead(ticket, null, err);
      }
    });
  };

  const pastePicture = () => {
    if (!attachable || !hasRoom()) return;
    const ticket = gate.begin();
    if (clipboard.get_formats().contain_mime_type('image/png')) pastePng(ticket);
    else pasteTexture(ticket);
  };

  const pasteFiles = () => {
    if (!hasRoom()) return;
    const ticket = gate.begin();
    clipboard.read_value_async(Gdk.FileList.$gtype, GLib.PRIORITY_DEFAULT, null, (_s, res) => {
      let failure: unknown = null;
      const current = gate.end(ticket, () => {
        try {
          addFiles((clipboard.read_value_finish(res) as Gdk.FileList).get_files());
        } catch (err) {
          failure = err;
        }
      });
      if (current && failure !== null) options.toast(errorMessage(failure));
      if (!gate.holding) stopHold();
    });
  };

  // GTK's own paste bindings (Ctrl+V on any layout, Shift+Insert, the menu) end in this signal.
  options.pasteInto.connect('paste-clipboard', () => {
    if (!attachable) return;
    const kind = pasteKind(holds());
    if (kind === 'files') {
      // A copy in the file manager also offers the paths as text, and the entry must not take them.
      options.pasteInto.stop_emission_by_name('paste-clipboard');
      pasteFiles();
    } else if (kind === 'picture') {
      pastePicture();
    }
  });

  // The same from the entry's menu, where a picture alone leaves "Paste" greyed out: on the context
  // menu and, with its icon, on the bubble that a touch long press raises.
  const pasteImage = new Gio.SimpleAction({ name: 'paste-image', enabled: false });
  pasteImage.connect('activate', pastePicture);
  const actions = new Gio.SimpleActionGroup();
  actions.add_action(pasteImage);
  options.pasteInto.insert_action_group('composer', actions);
  const syncPasteImage = () => pasteImage.set_enabled(attachable && holds().picture);
  const changed = clipboard.connect('changed', syncPasteImage);
  options.pasteInto.connect('destroy', () => {
    clipboard.disconnect(changed);
    gate.abandon();
    stopHold();
  });
  const item = Gio.MenuItem.new(_('Paste image'), 'composer.paste-image');
  item.set_attribute_value('touch-icon', GLib.Variant.new_string('insert-image-symbolic'));
  item.set_attribute_value('hidden-when', GLib.Variant.new_string('action-disabled'));
  const extra = new Gio.Menu();
  extra.append_item(item);
  options.pasteInto.set_extra_menu(extra);
  // A mouse has its right button, and a held left button starts a selection; only a finger long-presses.
  const longPress = new Gtk.GestureLongPress({ touchOnly: true });
  longPress.connect('pressed', () => {
    longPress.set_state(Gtk.EventSequenceState.CLAIMED);
    options.pasteInto.activate_action('menu.popup', null);
  });
  options.pasteInto.add_controller(longPress);

  return {
    button,
    strip: scroller,
    afterReading(proceed) {
      if (!gate.afterReading(proceed) || hold !== 0) return;
      hold = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PASTE_HOLD_MS, () => {
        hold = 0;
        if (gate.expire()) options.toast(_('The picture was not ready, so the message went without it'));
        return GLib.SOURCE_REMOVE;
      });
    },
    files: () => [...picked],
    clear() {
      gate.abandon();
      stopHold();
      for (const file of picked) discard(file);
      picked = [];
      render();
    },
    release() {
      for (const file of picked) forget(file);
      const handed = picked;
      picked = [];
      render();
      options.onChange();
      return handed;
    },
    dispose(files) {
      for (const file of files) discard(file);
    },
    setDescribable(on) {
      if (describable === on) return;
      describable = on;
      for (const file of picked) tiles.get(file.path)?.setDescribed(on, file.description);
    },
    addRecorded(file) {
      const { files } = mergePicked(picked, [file]);
      picked = files;
      render();
      options.onChange();
    },
    setAttachable(on, location = false, fileLabel = _('Attach a file')) {
      attachable = on;
      place = location;
      fileEntry = fileLabel;
      const label = location ? attachLabel(on, location) : fileLabel;
      button.set_tooltip_text(label);
      button.update_property([Gtk.AccessibleProperty.LABEL], [label]);
      syncPasteImage();
      button.set_visible(on || location);
      const dropped = on ? 0 : picked.length;
      if (dropped > 0) {
        for (const file of picked) discard(file);
        picked = [];
        render();
        options.onChange();
      }
      return dropped;
    },
  };
}
