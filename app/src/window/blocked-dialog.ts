/** The list of blocked senders, with Unblock; the block itself is set from a conversation row. */

import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import { _ } from '@curlew/protocol';
import {
  indexDbPath,
  listBlockedSenders,
  openIndexDb,
  unblockSender,
  type BlockedSender,
} from '@curlew/store';

/** The line a blocked sender shows: its title when the index has one, else the number or name. */
export function blockedTitle(sender: BlockedSender): string {
  return sender.remoteId.replace(/^name:/, '') || (sender.title ?? '');
}

function load(): BlockedSender[] {
  const db = openIndexDb(indexDbPath(), { busyTimeoutMs: 300 });
  try {
    return listBlockedSenders(db);
  } finally {
    db.close();
  }
}

export function presentBlocked(parent: Gtk.Window | null, onChanged: () => void): void {
  const page = new Adw.PreferencesPage();
  const group = new Adw.PreferencesGroup({
    title: _('Blocked numbers'),
    description: _('Texts from these senders are kept, but never announced and never counted as unread'),
  });
  page.add(group);
  const status = new Adw.StatusPage({
    iconName: 'action-unavailable-symbolic',
    title: _('No blocked numbers'),
    description: _('Block a sender from its conversation in the list'),
  });
  const stack = new Gtk.Stack();
  stack.add_named(page, 'list');
  stack.add_named(status, 'empty');
  const rows: Adw.ActionRow[] = [];
  const fill = (): void => {
    for (const row of rows.splice(0)) group.remove(row);
    let senders: BlockedSender[] = [];
    try {
      senders = load();
    } catch {
      // A busy index shows the empty page; reopening reads it again.
    }
    for (const sender of senders) {
      const row = new Adw.ActionRow({ title: blockedTitle(sender), useMarkup: false });
      if (sender.title !== null && sender.title !== blockedTitle(sender)) row.set_subtitle(sender.title);
      const button = new Gtk.Button({ label: _('Unblock'), valign: Gtk.Align.CENTER });
      button.connect('clicked', () => {
        const db = openIndexDb(indexDbPath(), { busyTimeoutMs: 300 });
        try {
          unblockSender(db, sender.backend, sender.accountId, sender.remoteId);
        } catch {
          // The row stays; the next try works.
        } finally {
          db.close();
        }
        fill();
        onChanged();
      });
      row.add_suffix(button);
      group.add(row);
      rows.push(row);
    }
    stack.set_visible_child_name(senders.length > 0 ? 'list' : 'empty');
  };
  fill();
  const toolbar = new Adw.ToolbarView();
  toolbar.add_top_bar(new Adw.HeaderBar());
  toolbar.set_content(stack);
  const dialog = new Adw.Dialog({ title: _('Blocked numbers'), contentWidth: 480, contentHeight: 500 });
  dialog.set_child(toolbar);
  dialog.present(parent);
}
