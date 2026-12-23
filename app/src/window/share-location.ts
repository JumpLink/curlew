/** The dialog that finds the own position and sends it once the person says so. */

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { _, geoUri } from '@curlew/protocol';

import { locate } from './locate.ts';
import { accuracyLabel, betterPosition, positionLabel, type Position } from './share-location-model.ts';

/** After this long the dialog says why it takes time; a phone's GPS may need minutes from cold. */
const SLOW_MS = 12_000;

export interface ShareLocationOptions {
  parent: Gtk.Widget;
  /** "Send via Telegram": the network is named before anything leaves (ADR 0028 §4). */
  sendLabel: string;
  onSend(position: Position): void;
  /** Where the position comes from; the portal unless a test says otherwise. */
  source?: typeof locate;
}

export function openShareLocation(options: ShareLocationOptions): Adw.Dialog {
  // A fixed height: what the page says changes while it is open, and it must not grow or cover itself.
  const dialog = new Adw.Dialog({ title: _('Share your location'), contentWidth: 360, contentHeight: 440 });
  let position: Position | null = null;

  const page = new Adw.StatusPage({
    title: _('Finding your position…'),
    paintable: null,
    vexpand: true,
  });
  page.add_css_class('compact');
  const spinner = new Adw.SpinnerPaintable({ widget: page });
  page.set_paintable(spinner);

  const map = new Gtk.Button({ label: _('Show on Map'), halign: Gtk.Align.CENTER, visible: false });
  map.add_css_class('pill');
  const send = new Gtk.Button({ label: options.sendLabel, halign: Gtk.Align.CENTER, sensitive: false });
  send.add_css_class('pill');
  send.add_css_class('suggested-action');
  const buttons = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 12 });
  buttons.append(send);
  buttons.append(map);
  page.set_child(buttons);
  const view = new Adw.ToolbarView({ content: page });
  view.add_top_bar(new Adw.HeaderBar());
  dialog.set_child(view);

  let slow = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SLOW_MS, () => {
    slow = 0;
    page.set_description(_('Indoors this can take a few minutes, or not work at all.'));
    return GLib.SOURCE_REMOVE;
  });
  const settled = (): void => {
    if (slow !== 0) GLib.source_remove(slow);
    slow = 0;
    page.set_paintable(null);
  };

  const stop = (options.source ?? locate)({
    onPosition: (next) => {
      settled();
      position = betterPosition(position, next);
      page.set_icon_name('mark-location-symbolic');
      page.set_title(positionLabel(position));
      page.set_description(accuracyLabel(position));
      send.set_sensitive(true);
      map.set_visible(true);
    },
    onUnavailable: () => {
      settled();
      page.set_icon_name('location-services-disabled-symbolic');
      page.set_title(_('Your position is not available'));
      page.set_description(_('Turn on location services in the settings and allow Curlew to use them.'));
      buttons.set_visible(false);
    },
  });
  dialog.connect('closed', () => {
    if (slow !== 0) GLib.source_remove(slow);
    slow = 0;
    stop();
  });
  map.connect('clicked', () => {
    const uri = position && geoUri(position.latitude, position.longitude);
    if (!uri) return;
    new Gtk.UriLauncher({ uri }).launch(null, null, (launcher, res) => {
      try {
        launcher?.launch_finish(res);
      } catch {
        // No maps app, or the person closed the chooser: the coordinates stay on screen.
      }
    });
  });
  send.connect('clicked', () => {
    if (!position) return;
    options.onSend(position);
    dialog.close();
  });
  dialog.present(options.parent);
  return dialog;
}
