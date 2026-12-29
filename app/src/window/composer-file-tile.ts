/**
 * What the composer shows of the files going with a message: a square picture, a card with icon,
 * name and size for everything else, and the tile that adds more. Every one has the same height,
 * so they wrap into even rows.
 */

import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import { _, fmt } from '@curlew/protocol';

import { durationLabel } from './attachment-model.ts';
import type { PickedFile } from './composer-files-model.ts';

/** The side of a tile: three fit side by side in a 360 px window, four on a 432 px phone. */
export const TILE_SIZE = 88;

/** The gap between two tiles. */
export const TILE_GAP = 8;

/** The room a file's name leaves for the remove button in the corner. */
const CORNER = 32;

export interface FileTile {
  widget: Gtk.Widget;
  /** Shows the decoded picture; does nothing on a card. */
  setTexture(texture: Gdk.Texture): void;
  /** Offers to describe the file, and shows whether that is done; not on a voice note. */
  setDescribed(offered: boolean, description: string | undefined): void;
}

interface TileActions {
  remove(): void;
  /** Shows the picture large. */
  open(): void;
  describe(): void;
}

/** The corner button that opens the description: "ALT", as people know it from the Fediverse. */
function describeButton(name: string, actions: TileActions) {
  const mark = new Gtk.Box({ spacing: 2 });
  const tick = new Gtk.Image({ iconName: 'object-select-symbolic', pixelSize: 10, visible: false });
  mark.append(tick);
  // TRANSLATORS: the mark for a picture's description ("alt text"); keep it as short as this.
  mark.append(new Gtk.Label({ label: _('ALT') }));
  const button = new Gtk.Button({
    child: mark,
    halign: Gtk.Align.START,
    valign: Gtk.Align.END,
    focusOnClick: false,
    visible: false,
  });
  button.add_css_class('curlew-tile-alt');
  button.connect('clicked', () => actions.describe());
  return {
    button,
    setDescribed(offered: boolean, description: string | undefined) {
      button.set_visible(offered);
      tick.set_visible(description !== undefined);
      const label = fmt(
        description === undefined ? _('Describe {file}') : _('Change the description of {file}'),
        {
          file: name,
        },
      );
      button.set_tooltip_text(description ?? label);
      button.update_property([Gtk.AccessibleProperty.LABEL], [label]);
    },
  };
}

function removable(content: Gtk.Widget, name: string, actions: TileActions): Gtk.Overlay {
  const tile = new Gtk.Overlay({ child: content, valign: Gtk.Align.START });
  const label = fmt(_('Remove {file}'), { file: name });
  const button = new Gtk.Button({
    iconName: 'window-close-symbolic',
    tooltipText: label,
    halign: Gtk.Align.END,
    valign: Gtk.Align.START,
    // A tap must not take the focus from the entry: on a phone the keyboard would go with it.
    focusOnClick: false,
  });
  button.add_css_class('curlew-tile-remove');
  button.update_property([Gtk.AccessibleProperty.LABEL], [label]);
  button.connect('clicked', () => actions.remove());
  tile.add_overlay(button);
  const keys = new Gtk.EventControllerKey();
  keys.connect('key-pressed', (_controller, keyval) => {
    if (keyval !== Gdk.KEY_Delete && keyval !== Gdk.KEY_KP_Delete && keyval !== Gdk.KEY_BackSpace)
      return false;
    actions.remove();
    return true;
  });
  tile.add_controller(keys);
  return tile;
}

/** A picture, cropped to the square; a click shows it whole. */
export function pictureTile(file: PickedFile, actions: TileActions): FileTile {
  // An overlay's own child sets its size, so a picture of any shape leaves the tile square.
  const square = new Gtk.Overlay({
    child: new Gtk.Box({ widthRequest: TILE_SIZE, heightRequest: TILE_SIZE }),
  });
  const waiting = new Gtk.Image({ iconName: 'image-x-generic-symbolic', pixelSize: 24 });
  waiting.add_css_class('dim-label');
  const picture = new Gtk.Picture({ contentFit: Gtk.ContentFit.COVER, canShrink: true });
  square.add_overlay(waiting);
  square.add_overlay(picture);
  const button = new Gtk.Button({
    child: square,
    tooltipText: `${file.name}\n${GLib.format_size(file.size)}`,
    overflow: Gtk.Overflow.HIDDEN,
    focusOnClick: false,
  });
  button.add_css_class('curlew-tile');
  button.update_property([Gtk.AccessibleProperty.LABEL], [fmt(_('Image: {name}'), { name: file.name })]);
  button.connect('clicked', () => actions.open());
  const widget = removable(button, file.name, actions);
  const alt = describeButton(file.name, actions);
  widget.add_overlay(alt.button);
  return {
    widget,
    setDescribed: alt.setDescribed,
    setTexture(texture) {
      waiting.set_visible(false);
      picture.set_paintable(texture);
    },
  };
}

/** Any other file, or a recorded voice note: icon, name and size (or length). */
export function fileCard(file: PickedFile, actions: TileActions): FileTile {
  const voice = file.voiceMs !== undefined;
  const type = Gio.content_type_guess(file.name, null)[0] ?? 'application/octet-stream';
  const icon = new Gtk.Image({
    gicon: voice
      ? Gio.ThemedIcon.new('audio-input-microphone-symbolic')
      : Gio.content_type_get_symbolic_icon(type),
    pixelSize: 24,
  });
  const name = new Gtk.Label({
    label: voice ? _('Voice message') : file.name,
    xalign: 0,
    ellipsize: Pango.EllipsizeMode.MIDDLE,
    hexpand: true,
    // The card's width decides, not the name's.
    widthChars: 1,
    maxWidthChars: 1,
  });
  const detail = new Gtk.Label({
    label: voice ? durationLabel(file.voiceMs) : GLib.format_size(file.size),
    xalign: 0,
  });
  detail.add_css_class('caption');
  detail.add_css_class('dim-label');
  const text = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, valign: Gtk.Align.CENTER });
  text.append(name);
  text.append(detail);
  // As wide as two tiles, so cards and pictures share a grid.
  const card = new Gtk.Box({
    spacing: 10,
    widthRequest: 2 * TILE_SIZE + TILE_GAP,
    heightRequest: TILE_SIZE,
  });
  card.add_css_class('curlew-tile');
  icon.set_margin_start(14);
  text.set_margin_end(CORNER);
  card.append(icon);
  card.append(text);
  if (!voice) card.set_tooltip_text(file.name);
  const widget = removable(card, voice ? _('Voice message') : file.name, actions);
  const alt = describeButton(file.name, actions);
  // Beside the icon, where no name can be under it.
  if (!voice) widget.add_overlay(alt.button);
  return { widget, setTexture() {}, setDescribed: alt.setDescribed };
}

/** The last tile: a plus that picks more files. */
export function addTile(pick: () => void): Gtk.Button {
  const button = new Gtk.Button({
    iconName: 'list-add-symbolic',
    tooltipText: _('Attach files'),
    widthRequest: TILE_SIZE,
    heightRequest: TILE_SIZE,
    valign: Gtk.Align.START,
    focusOnClick: false,
  });
  button.add_css_class('curlew-tile-add');
  button.update_property([Gtk.AccessibleProperty.LABEL], [_('Attach files')]);
  button.connect('clicked', pick);
  return button;
}
