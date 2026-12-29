/** The attachments of one bubble: a picture for an image, a tile with name, size and buttons for the rest. */

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import { _, fmt, _n, errorMessage } from '@curlew/protocol';
import type { MessageRef } from '@curlew/protocol';

import { audioPlayer } from './audio-player.ts';
import type { AlbumItem } from './media-viewer.ts';
import {
  type AttachmentKind,
  attachmentKind,
  boundedSize,
  BUBBLE_MAX_IMAGE_HEIGHT,
  BUBBLE_MAX_IMAGE_WIDTH,
  durationLabel,
  effectiveMime,
  isGridMedia,
  autoFetchLimit,
  isOpenable,
  isSignedOutFailure,
  leadsWithMedia,
  rowState,
  showsInline,
  showsPlayer,
  posterSource,
  showsPoster,
  showsVideoBox,
  tileAction,
} from './attachment-model.ts';
import {
  type AttachmentSource,
  cachedAttachment,
  fetchAttachment,
  fetchThumbnail,
  blockedBySignOut,
  isSignedOut,
  noteFetchFailure,
  loadPoster,
  loadTexture,
  stillTexture,
  wantsThumbnail,
  openWithDesktop,
  saveCopyAs,
} from './attachment-store.ts';
import { attachmentLine, type AttachmentInfo } from './conversation-model.ts';
import { type GridCell, gridLayout, MAX_GRID_CELLS } from './media-grid-model.ts';
import type { SilentVideoHost } from './video-preview.ts';

export interface AttachmentHandlers {
  /** Opens the viewer on an image or a video; `album` is the message's other pictures and videos. */
  view(source: AttachmentSource, kind: AttachmentKind, album?: readonly AlbumItem[]): void;
  toast(text: string): void;
  /** Starts `load` once `widget` is near the visible part of the history. */
  whenVisible(widget: Gtk.Widget, load: () => void): void;
  /** Where a lone video's silent preview signs up; absent, videos stay a still frame. */
  silentVideo?: SilentVideoHost;
}

const PLACEHOLDER = { width: 240, height: 160 };

export function attachmentName(info: AttachmentInfo): string {
  return info.filename ?? attachmentLine(info);
}

/** What a picture or video is called to somebody who cannot see it: its description, else its name. */
export function spokenLabel(info: AttachmentInfo, kind: AttachmentKind): string {
  const name = info.description || attachmentName(info);
  return kind === 'video' ? fmt(_('Video: {name}'), { name }) : fmt(_('Image: {name}'), { name });
}

function sizeText(info: AttachmentInfo): string {
  const mime = effectiveMime(info);
  const type = mime ? Gio.content_type_get_description(mime) : '';
  return info.size === null || info.size === undefined
    ? type
    : [type, GLib.format_size(info.size)].filter(Boolean).join(' · ');
}

function tile(source: AttachmentSource, handlers: AttachmentHandlers): Gtk.Widget {
  const { info } = source;
  const kind = attachmentKind(info);
  const name = attachmentName(info);
  const box = new Gtk.Box({ spacing: 10, marginStart: 8, marginEnd: 8, marginTop: 8, marginBottom: 8 });
  box.add_css_class('card');
  box.set_tooltip_text(name);
  const mime = effectiveMime(info) ?? 'application/octet-stream';
  box.append(new Gtk.Image({ gicon: Gio.content_type_get_icon(mime), pixelSize: 32, marginStart: 4 }));

  const text = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    hexpand: true,
    valign: Gtk.Align.CENTER,
  });
  text.append(
    new Gtk.Label({ label: name, xalign: 0, ellipsize: Pango.EllipsizeMode.MIDDLE, maxWidthChars: 28 }),
  );
  const plain = sizeText(info);
  const detail = new Gtk.Label({
    label: plain,
    xalign: 0,
    ellipsize: Pango.EllipsizeMode.END,
    maxWidthChars: 28,
  });
  detail.add_css_class('caption');
  detail.add_css_class('dim-label');
  text.append(detail);
  box.append(text);

  const openable = isOpenable(info);
  const action = tileAction(kind);
  const buttons: Gtk.Button[] = [];
  // A signed-out account cannot load anything: say so and offer nothing that would fail.
  const applyState = (signedOut: boolean): void => {
    const state = rowState(info, signedOut);
    detail.set_label(
      state.signInHint
        ? kind === 'image'
          ? _('Sign in again to load this image')
          : _('Sign in again to load this file')
        : plain,
    );
    for (const button of buttons) {
      button.set_sensitive(state.canFetch);
      if (!state.canFetch) button.set_tooltip_text(_('Sign in again to download this'));
    }
  };
  let open: Gtk.Button | null = null;
  let save: Gtk.Button | null = null;
  if (openable) {
    open = new Gtk.Button({
      iconName: action === 'view' ? 'media-playback-start-symbolic' : 'document-open-symbolic',
      tooltipText: action === 'view' ? _('Play') : _('Open'),
      valign: Gtk.Align.CENTER,
    });
    save = new Gtk.Button({
      iconName: 'document-save-symbolic',
      tooltipText: _('Save as…'),
      valign: Gtk.Align.CENTER,
    });
    for (const button of [open, save]) {
      buttons.push(button);
      button.add_css_class('flat');
      button.add_css_class('circular');
      box.append(button);
    }
  }

  applyState(blockedBySignOut(source));
  if (openable) {
    // The button is blocked while the part is fetched, so a second click cannot start a second fetch.
    const run = (button: Gtk.Button, work: (path: string, window: Gtk.Window | null) => Promise<unknown>) => {
      button.set_sensitive(false);
      const window = button.get_root() as Gtk.Window | null;
      void fetchAttachment(source)
        .then((path) => work(path, window))
        .catch((err: unknown) => {
          if (noteFetchFailure(source.ref, err) || isSignedOutFailure(err)) {
            if (button.get_root() !== null) applyState(true);
            return;
          }
          handlers.toast(fmt(_('Could not fetch the attachment: {error}'), { error: errorMessage(err) }));
        })
        // The window may have been closed while the part was fetched; a button that is gone from
        // the tree has no state left to restore.
        .finally(() => {
          if (button.get_root() !== null)
            button.set_sensitive(rowState(info, blockedBySignOut(source)).canFetch);
        });
    };
    open!.connect('clicked', () => {
      if (action === 'view') handlers.view(source, kind);
      else run(open!, (path, window) => openWithDesktop(window, path));
    });
    save!.connect('clicked', () =>
      run(save!, (path, window) => saveCopyAs(window, path, GLib.path_get_basename(path))),
    );
  }
  return box;
}

/** A placeholder tile for a chat message whose backend said it has attachments but gave no descriptors yet. */
function genericTile(): Gtk.Widget {
  const box = new Gtk.Box({ spacing: 10, marginStart: 8, marginEnd: 8, marginTop: 8, marginBottom: 8 });
  box.add_css_class('card');
  box.set_tooltip_text(_('Attachment'));
  box.append(
    new Gtk.Image({
      gicon: Gio.content_type_get_icon('application/octet-stream'),
      pixelSize: 32,
      marginStart: 4,
    }),
  );
  const text = new Gtk.Label({
    label: _('Attachment'),
    xalign: 0,
    ellipsize: Pango.EllipsizeMode.MIDDLE,
    maxWidthChars: 28,
  });
  text.add_css_class('dim-label');
  box.append(text);
  return box;
}

/** What an inline preview paints: the picture, or a video's first frame, and its natural size. */
interface Painted {
  paintable: Gdk.Paintable;
  width: number;
  height: number;
}

/** A round OSD symbol over a preview. A button only for its look: it lets the press through. */
function osdSymbol(iconName: string, halign: Gtk.Align, valign: Gtk.Align): Gtk.Widget {
  const badge = new Gtk.Button({ iconName, halign, valign, canTarget: false, canFocus: false });
  badge.add_css_class('osd');
  badge.add_css_class('circular');
  return badge;
}

/** What a preview hands over once its picture is on screen, for a silent video to take over. */
interface PaintedPreview {
  path: string;
  image: Gtk.Picture;
  frame: Gtk.Overlay;
  /** The play symbol of a video, which a running preview hides. */
  playSymbol: Gtk.Widget | null;
  paintable: Gdk.Paintable;
}

/**
 * A preview that loads when it is near the screen and opens the viewer when pressed; a failed load
 * becomes the tile. A video's carries a play symbol so it is not mistaken for a picture, and its
 * length. In a grid (`cell`) it has the cell's fixed size, crops to fill it, and a failed load
 * leaves the cell dark with the symbol: a tile would not fit. `paint` null shows only that dark
 * cell, for a part too big to fetch unasked.
 */
function inlinePreview(
  source: AttachmentSource,
  handlers: AttachmentHandlers,
  kind: AttachmentKind,
  paint: ((path: string, scale: number) => Promise<Painted>) | null,
  cell: GridCell | null = null,
  painted: ((shown: PaintedPreview) => void) | null = null,
  album?: readonly AlbumItem[],
  still: ((scale: number) => Promise<Painted | null>) | null = null,
): Gtk.Widget {
  // A lone picture fills the bubble's width (the bubble hugs its widest part); a grid cell has its size.
  const slot = new Gtk.Box({ halign: cell ? Gtk.Align.START : Gtk.Align.FILL, hexpand: !cell });
  // Not a `Gtk.Button`: its padding would leave a rim around a picture that runs to the bubble's edge.
  const frame = new Gtk.Overlay({
    halign: cell ? Gtk.Align.START : Gtk.Align.FILL,
    hexpand: !cell,
    overflow: Gtk.Overflow.HIDDEN,
    focusable: true,
    accessibleRole: Gtk.AccessibleRole.BUTTON,
  });
  frame.set_cursor_from_name('pointer');
  const image = new Gtk.Picture({
    contentFit: Gtk.ContentFit.COVER,
    canShrink: true,
    widthRequest: cell?.width ?? PLACEHOLDER.width,
    heightRequest: cell?.height ?? PLACEHOLDER.height,
  });
  // The dark box of a video that shows no frame: the `osd` surface follows light and dark mode.
  const darken = () => {
    image.add_css_class('osd');
    if (cell) return;
    const { width, height } = source.info;
    if (width && height) {
      const size = boundedSize({ width, height });
      image.set_size_request(size.width, size.height);
    }
  };
  if (!paint && !(source.info.thumbPath || source.info.blurHash) && (cell || kind === 'video')) darken();
  const name = source.info.description || attachmentName(source.info);
  frame.set_tooltip_text(name);
  frame.update_property([Gtk.AccessibleProperty.LABEL], [spokenLabel(source.info, kind)]);
  const spinner = new Adw.Spinner({
    halign: Gtk.Align.CENTER,
    valign: Gtk.Align.CENTER,
    widthRequest: 32,
    heightRequest: 32,
    visible: false,
  });
  frame.set_child(image);
  frame.add_overlay(spinner);
  let playSymbol: Gtk.Widget | null = null;
  if (kind === 'video') {
    playSymbol = osdSymbol('media-playback-start-symbolic', Gtk.Align.CENTER, Gtk.Align.CENTER);
    frame.add_overlay(playSymbol);
    const length = durationLabel(source.info.durationMs);
    if (length) {
      const badge = new Gtk.Label({
        label: length,
        halign: Gtk.Align.START,
        valign: Gtk.Align.START,
        marginStart: 6,
        marginTop: 6,
        canTarget: false,
      });
      badge.add_css_class('osd');
      badge.add_css_class('caption');
      badge.add_css_class('numeric');
      frame.add_overlay(badge);
    }
  }
  slot.append(frame);
  const open = () => handlers.view(source, kind, album);
  const tap = new Gtk.GestureClick({ button: 1 });
  tap.connect('released', open);
  frame.add_controller(tap);
  const keys = new Gtk.EventControllerKey();
  keys.connect('key-pressed', (_controller, keyval) => {
    if (keyval !== Gdk.KEY_Return && keyval !== Gdk.KEY_KP_Enter && keyval !== Gdk.KEY_space) return false;
    open();
    return true;
  });
  frame.add_controller(keys);

  // A cell or video that cannot load for a dead session says so, instead of staying a bare dark box.
  let noted = false;
  const signedOutNote = (): void => {
    if (noted) return;
    noted = true;
    const hint =
      kind === 'video' ? _('Sign in again to load this video') : _('Sign in again to load this image');
    const note = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL,
      spacing: 4,
      halign: Gtk.Align.CENTER,
      valign: Gtk.Align.CENTER,
      canTarget: false,
    });
    note.append(new Gtk.Image({ iconName: 'dialog-password-symbolic', pixelSize: 24 }));
    const label = new Gtk.Label({
      label: hint,
      wrap: true,
      justify: Gtk.Justification.CENTER,
      maxWidthChars: 18,
      marginStart: 6,
      marginEnd: 6,
    });
    label.add_css_class('caption');
    note.append(label);
    frame.add_overlay(note);
    frame.set_tooltip_text(`${name}\n${hint}`);
    playSymbol?.set_visible(false);
  };

  const fail = (error?: unknown) => {
    console.warn(
      `attachment ${source.info.filename ?? '(unnamed)'} could not be shown inline: ${errorMessage(error)}`,
    );
    spinner.set_visible(false);
    if (cell || kind === 'video') {
      image.set_paintable(null);
      darken();
      if (isSignedOutFailure(error) || isSignedOut(source.ref)) signedOutNote();
      return;
    }
    slot.remove(frame);
    const fallback = tile(source, handlers);
    fallback.set_margin_start(12);
    fallback.set_margin_end(12);
    slot.append(fallback);
  };
  let settled = false;
  // A stored thumbnail or blurHash stands in without any fetch (ADR 0017): for a video it is the
  // poster, for an image the placeholder until the full picture is decoded.
  const paintStill = (): void => {
    if (!still) return;
    const scale = frame.get_scale_factor();
    void still(scale)
      .then((shown) => {
        if (!shown || settled || frame.get_root() === null) return;
        image.set_paintable(shown.paintable);
        image.remove_css_class('osd');
        if (!cell) {
          const size = boundedSize({ width: shown.width / scale, height: shown.height / scale });
          image.set_size_request(size.width, size.height);
        }
      })
      .catch((error: unknown) => {
        if (!paint && !settled && frame.get_root() !== null) fail(error);
      });
  };
  // A thumbnail the network offers is fetched by its handle first, then painted; the full file of an
  // image is fetched alongside and wins when it arrives.
  const ensureStill = (): void => {
    if (!wantsThumbnail(source)) {
      paintStill();
      return;
    }
    void fetchThumbnail(source).then(paintStill);
  };
  const load = (): void => {
    if (!paint) {
      ensureStill();
      return;
    }
    ensureStill();
    spinner.set_visible(true);
    // The box the bubble gives a picture, in the pixels the texture is decoded at.
    const scale = frame.get_scale_factor();
    void fetchAttachment(source, undefined, kind === 'image' ? autoFetchLimit(source.info) : undefined)
      .then((path) => paint(path, scale).then((shown) => ({ path, shown })))
      .then(({ path, shown }) => {
        // The bubble left the window while the picture decoded; there is nothing to paint into.
        if (frame.get_root() === null) return;
        settled = true;
        image.set_paintable(shown.paintable);
        image.remove_css_class('osd');
        if (!cell) {
          const size = boundedSize({ width: shown.width / scale, height: shown.height / scale });
          image.set_size_request(size.width, size.height);
        }
        spinner.set_visible(false);
        painted?.({ path, image, frame, playSymbol, paintable: shown.paintable });
      })
      .catch((error: unknown) => {
        if (frame.get_root() === null) return;
        settled = true;
        fail(error);
      });
  };
  if (!paint && !still && isSignedOut(source.ref)) signedOutNote();
  if (paint || still) handlers.whenVisible(frame, load);
  return slot;
}

function picture(
  source: AttachmentSource,
  handlers: AttachmentHandlers,
  cell: GridCell | null = null,
  album?: readonly AlbumItem[],
): Gtk.Widget {
  const box = {
    width: cell?.width ?? BUBBLE_MAX_IMAGE_WIDTH,
    height: cell?.height ?? BUBBLE_MAX_IMAGE_HEIGHT,
  };
  return inlinePreview(
    source,
    handlers,
    'image',
    async (path, scale) => {
      const texture = await loadTexture(path, { width: box.width * scale, height: box.height * scale });
      return { paintable: texture, width: texture.get_width(), height: texture.get_height() };
    },
    cell,
    null,
    album,
    stillOf(source.info, box),
  );
}

/** The stored thumbnail or blurHash of a part as a painted still; null when it has neither. */
function stillOf(
  info: AttachmentInfo,
  box: { width: number; height: number },
): ((scale: number) => Promise<Painted | null>) | null {
  if (!info.thumbPath && !info.blurHash && !info.thumbFetchable) return null;
  return async (scale) => {
    const texture = await stillTexture(info, { width: box.width * scale, height: box.height * scale });
    if (!texture) return null;
    // The frame is the part's own shape; the small picture is only scaled up into it.
    const width = info.width && info.height ? info.width * scale : texture.get_width();
    const height = info.width && info.height ? info.height * scale : texture.get_height();
    return { paintable: texture, width, height };
  };
}

function poster(
  source: AttachmentSource,
  handlers: AttachmentHandlers,
  cell: GridCell | null = null,
  album?: readonly AlbumItem[],
): Gtk.Widget {
  const box = {
    width: cell?.width ?? BUBBLE_MAX_IMAGE_WIDTH,
    height: cell?.height ?? BUBBLE_MAX_IMAGE_HEIGHT,
  };
  // Never fetch a whole video for its frame: the cached file when there is one, else the stored still.
  const cached = posterSource(source.info, cachedAttachment(source)).from === 'file';
  return inlinePreview(
    source,
    handlers,
    'video',
    cached
      ? async (path) => {
          const frame = await loadPoster(path);
          return {
            paintable: frame,
            width: frame.get_intrinsic_width(),
            height: frame.get_intrinsic_height(),
          };
        }
      : null,
    cell,
    cell || !handlers.silentVideo || !cached ? null : (shown) => silentPreview(handlers.silentVideo!, shown),
    album,
    cached ? null : stillOf(source.info, box),
  );
}

/**
 * A lone video's silent preview: muted, looped, with a speaker-off symbol over it. It plays only
 * while the host says so, and goes back to its still frame when it stops.
 */
function silentPreview(host: SilentVideoHost, shown: PaintedPreview): void {
  const muted = osdSymbol('audio-volume-muted-symbolic', Gtk.Align.END, Gtk.Align.START);
  muted.set_margin_end(6);
  muted.set_margin_top(6);
  muted.set_visible(false);
  shown.frame.add_overlay(muted);
  let media: Gtk.MediaFile | null = null;
  host.register({
    widget: shown.frame,
    start: () => {
      media = Gtk.MediaFile.new_for_filename(shown.path);
      media.set_muted(true);
      media.set_loop(true);
      shown.image.set_paintable(media);
      muted.set_visible(true);
      shown.playSymbol?.set_visible(false);
      media.play();
    },
    stop: () => {
      muted.set_visible(false);
      shown.playSymbol?.set_visible(true);
      if (media) {
        media.pause();
        media.clear();
        media = null;
      }
      shown.image.set_paintable(shown.paintable);
    },
  });
}

/** A video of any size whose bytes already sit in the previews cache: its frame costs no fetch. */
function cachedVideo(source: AttachmentSource): boolean {
  return (
    attachmentKind(source.info) === 'video' && isOpenable(source.info) && cachedAttachment(source) !== null
  );
}

/** One cell of the grid: the picture or first frame when it may load unasked, else the dark cell. */
function gridCell(
  source: AttachmentSource,
  handlers: AttachmentHandlers,
  cell: GridCell,
  album: readonly AlbumItem[],
): Gtk.Widget {
  const { info } = source;
  if (showsInline(info)) return picture(source, handlers, cell, album);
  if (showsPoster(info) || cachedVideo(source)) return poster(source, handlers, cell, album);
  return inlinePreview(source, handlers, attachmentKind(info), null, cell, null, album);
}

/** A message's pictures and videos as one block (docs/design/media-grid.md). */
function mediaGrid(
  ref: MessageRef,
  media: readonly AttachmentInfo[],
  handlers: AttachmentHandlers,
): Gtk.Widget {
  const layout = gridLayout(media, BUBBLE_MAX_IMAGE_WIDTH);
  const fixed = new Gtk.Fixed({ halign: Gtk.Align.START, overflow: Gtk.Overflow.HIDDEN });
  fixed.set_size_request(layout.width, layout.height);
  const album: AlbumItem[] = media.map((info) => ({
    source: { ref: info.ref ?? ref, info },
    kind: attachmentKind(info),
  }));
  layout.cells.forEach((cell, i) => {
    const info = media[i] as AttachmentInfo;
    fixed.put(gridCell({ ref: info.ref ?? ref, info }, handlers, cell, album), cell.x, cell.y);
  });
  return fixed;
}

/** The attachments of a message, stacked; `more` names the ones left out. */
export function attachmentList(
  ref: MessageRef,
  shown: readonly AttachmentInfo[],
  more: number,
  handlers: AttachmentHandlers,
  generic = false,
): Gtk.Box {
  const list = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 6 });
  // A picture block in front runs to the bubble's edges; the rest keeps the bubble's side padding.
  const bleeds = leadsWithMedia(shown);
  if (bleeds) list.add_css_class('bleeds');
  const inset = <T extends Gtk.Widget>(widget: T): T => {
    widget.set_margin_start(12);
    widget.set_margin_end(12);
    return widget;
  };
  // Two or more pictures and videos form a grid; one keeps its own shape. The rest stay tiles.
  const media = shown.filter(isGridMedia).slice(0, MAX_GRID_CELLS);
  const gridded = media.length > 1 ? new Set(media) : new Set<AttachmentInfo>();
  let placed = false;
  for (const info of shown) {
    if (gridded.has(info)) {
      if (!placed) list.append(mediaGrid(ref, media, handlers));
      placed = true;
      continue;
    }
    const source = { ref: info.ref ?? ref, info };
    list.append(
      showsInline(info)
        ? picture(source, handlers)
        : showsPoster(info) || cachedVideo(source)
          ? poster(source, handlers)
          : showsVideoBox(info)
            ? inlinePreview(source, handlers, 'video', null)
            : showsPlayer(info)
              ? inset(audioPlayer(source, handlers.toast))
              : inset(tile(source, handlers)),
    );
  }
  if (generic) list.append(inset(genericTile()));
  if (more > 0) {
    const rest = new Gtk.Label({
      label: fmt(_n('and {n} more attachment', 'and {n} more attachments', more), { n: more }),
      xalign: 0,
    });
    rest.add_css_class('caption');
    rest.add_css_class('dim-label');
    list.append(inset(rest));
  }
  return list;
}
