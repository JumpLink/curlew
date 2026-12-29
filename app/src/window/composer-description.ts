/** The dialog in which the person says what a file shows, for people who cannot see it. */

import Adw from 'gi://Adw?version=1';
import Gdk from 'gi://Gdk?version=4.0';
import Gtk from 'gi://Gtk?version=4.0';
import { _ } from '@curlew/protocol';

import type { PickedFile } from './composer-files-model.ts';

/** The picture stays in sight while one writes about it, and leaves room for a phone's keyboard. */
const PREVIEW_HEIGHT = 140;

/** Asks for the description of `file`; `done` gets the new one, '' for none, and is not called on cancel. */
export function askDescription(
  parent: Gtk.Widget | null,
  file: PickedFile,
  texture: Gdk.Texture | null,
  done: (description: string) => void,
): void {
  const dialog = new Adw.AlertDialog({
    heading: _('Describe this file'),
    body: _('Say what is to be seen or heard, for people who cannot see or hear it.'),
  });
  const box = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 });
  if (texture) {
    const preview = new Gtk.Picture({
      paintable: texture,
      contentFit: Gtk.ContentFit.CONTAIN,
      canShrink: true,
      heightRequest: PREVIEW_HEIGHT,
      accessibleRole: Gtk.AccessibleRole.PRESENTATION,
    });
    box.append(preview);
  }
  const text = new Gtk.TextView({
    wrapMode: Gtk.WrapMode.WORD_CHAR,
    acceptsTab: false,
    topMargin: 8,
    bottomMargin: 8,
    leftMargin: 8,
    rightMargin: 8,
  });
  text.update_property([Gtk.AccessibleProperty.LABEL], [_('Description')]);
  text.get_buffer().set_text(file.description ?? '', -1);
  const scroller = new Gtk.ScrolledWindow({
    hscrollbarPolicy: Gtk.PolicyType.NEVER,
    minContentHeight: 88,
    maxContentHeight: 160,
    propagateNaturalHeight: true,
    // The card's round corners, for the white field in it too.
    overflow: Gtk.Overflow.HIDDEN,
    child: text,
  });
  scroller.add_css_class('card');
  box.append(scroller);
  dialog.set_extra_child(box);
  dialog.add_response('cancel', _('Cancel'));
  dialog.add_response('save', _('Save'));
  dialog.set_response_appearance('save', Adw.ResponseAppearance.SUGGESTED);
  dialog.set_default_response('save');
  dialog.set_close_response('cancel');
  dialog.set_focus(text);
  dialog.connect('response', (_dialog: Adw.AlertDialog, response: string) => {
    if (response !== 'save') return;
    const buffer = text.get_buffer();
    done(buffer.get_text(buffer.get_start_iter(), buffer.get_end_iter(), false).trim());
  });
  dialog.present(parent);
}
