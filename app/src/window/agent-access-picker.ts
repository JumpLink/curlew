/**
 * "Choose chats": pick the people and groups an AI agent may read or write to, by name and picture
 * instead of by address. Several at once, on any network. What a choice writes is in
 * `agent-access-picker-model.ts`.
 */

import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import Pango from 'gi://Pango?version=1.0';
import { _, _n, fmt } from '@curlew/protocol';

import { choiceRow, errorText, modesText } from './agent-access-choice.ts';
import { type EditResult, type PolicyEdit, type RuleView, setRules } from './agent-access-model.ts';
import { filterRows, type PickRow, pickRows, rulesForChat } from './agent-access-picker-model.ts';
import { showPicture } from './contact-picture.ts';
import { avatarSeed, initials, type ListEntry, protocolLabel } from './conversation-list-model.ts';

interface RowParts {
  avatar: Adw.Bin;
  title: Gtk.Label;
  subtitle: Gtk.Label;
  modes: Gtk.Label;
  check: Gtk.CheckButton;
}

export function presentChatPicker(
  parent: Gtk.Window | null,
  entries: readonly ListEntry[],
  accountLabels: ReadonlyMap<string, string>,
  rules: readonly RuleView[],
  onEdit: (edit: PolicyEdit) => EditResult,
): Adw.Dialog {
  const rows = pickRows(entries, accountLabels, rules);
  const picked = new Map<string, PickRow>();
  let shown: PickRow[] = rows;

  const dialog = new Adw.Dialog({ title: _('Choose chats'), contentWidth: 420, contentHeight: 680 });
  const cancel = Gtk.Button.new_with_label(_('Cancel'));
  cancel.connect('clicked', () => dialog.close());
  const submit = Gtk.Button.new_with_label(_('Add'));
  submit.add_css_class('suggested-action');
  submit.set_sensitive(false);
  const title = new Adw.WindowTitle({ title: _('Chats') });
  const header = new Adw.HeaderBar({
    showStartTitleButtons: false,
    showEndTitleButtons: false,
    titleWidget: title,
  });
  header.pack_start(cancel);
  header.pack_end(submit);

  const search = new Gtk.SearchEntry({ placeholderText: _('Search people and groups'), hexpand: true });
  const searchBox = new Gtk.Box({ marginStart: 12, marginEnd: 12, marginBottom: 6 });
  searchBox.append(search);

  // A ListView builds rows only for what is on screen: an index can hold thousands of chats.
  const model = new Gtk.StringList();
  const parts = new WeakMap<Gtk.Widget, RowParts>();
  /** The boxes on screen by chat, so a toggle redraws its box and keeps the keyboard focus on the row. */
  const checks = new Map<string, Gtk.CheckButton>();
  const factory = new Gtk.SignalListItemFactory();
  // Plain boxes and labels: an `Adw.ActionRow` belongs into a list box and warns once per row here.
  factory.connect('setup', (_f, item) => {
    const row = new Gtk.Box({ spacing: 12, marginTop: 6, marginBottom: 6 });
    const avatar = new Adw.Bin({ valign: Gtk.Align.CENTER });
    const words = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL,
      valign: Gtk.Align.CENTER,
      hexpand: true,
    });
    const label = (): Gtk.Label => new Gtk.Label({ xalign: 0, ellipsize: Pango.EllipsizeMode.END });
    const own: RowParts = {
      avatar,
      title: label(),
      subtitle: label(),
      modes: label(),
      // The whole row toggles; the box only shows the state.
      check: new Gtk.CheckButton({ canTarget: false, focusable: false, valign: Gtk.Align.CENTER }),
    };
    words.append(own.title);
    for (const line of [own.subtitle, own.modes]) {
      line.add_css_class('caption');
      line.add_css_class('dim-label');
      words.append(line);
    }
    row.append(avatar);
    row.append(words);
    row.append(own.check);
    parts.set(row, own);
    (item as Gtk.ListItem).set_child(row);
  });
  factory.connect('bind', (_f, item) => {
    const listItem = item as Gtk.ListItem;
    const pick = shown[listItem.get_position()];
    const own = parts.get(listItem.get_child() as Gtk.Box);
    if (!pick || !own) return;
    own.title.set_label(pick.title);
    own.subtitle.set_label(pick.subtitle);
    own.modes.set_label(pick.modes === undefined ? '' : modesText(pick.modes));
    own.modes.set_visible(pick.modes !== undefined);
    own.check.set_active(picked.has(pick.key));
    checks.set(pick.key, own.check);
    listItem.set_accessible_label(`${pick.title}, ${pick.subtitle}`);
    own.check.update_property([Gtk.AccessibleProperty.LABEL], [pick.title]);
    // A new avatar per bind: a picture that arrives late must not land on the next chat's row.
    const avatar = new Adw.Avatar({
      size: 40,
      text: avatarSeed(pick.person),
      showInitials: initials(pick.title) !== '',
    });
    showPicture(avatar, pick.person);
    own.avatar.set_child(avatar);
    own.avatar.set_tooltip_text(protocolLabel(pick.chat.backend));
  });
  factory.connect('unbind', (_f, item) => {
    const check = parts.get((item as Gtk.ListItem).get_child() as Gtk.Box)?.check;
    for (const [key, bound] of checks) if (bound === check) checks.delete(key);
  });

  const list = new Gtk.ListView({
    model: new Gtk.NoSelection({ model }),
    factory,
    singleClickActivate: true,
  });
  list.add_css_class('navigation-sidebar');
  const scroller = new Gtk.ScrolledWindow({ hscrollbarPolicy: Gtk.PolicyType.NEVER, vexpand: true });
  scroller.set_child(list);
  const empty = new Adw.StatusPage({
    iconName: 'system-search-symbolic',
    title: _('No chat found'),
    vexpand: true,
  });
  empty.add_css_class('compact');
  const stack = new Gtk.Stack();
  stack.add_named(scroller, 'list');
  stack.add_named(empty, 'empty');

  const read = choiceRow(_('Read messages'), 'allow');
  const write = choiceRow(_('Send messages'), 'unset');
  const problem = new Gtk.Label({ wrap: true, xalign: 0, visible: false, marginStart: 12, marginEnd: 12 });
  problem.add_css_class('error');
  const modes = new Gtk.ListBox({ selectionMode: Gtk.SelectionMode.NONE });
  modes.add_css_class('boxed-list');
  modes.append(read.row);
  modes.append(write.row);
  const bottom = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 6,
    marginTop: 12,
    marginBottom: 12,
    marginStart: 12,
    marginEnd: 12,
  });
  bottom.append(modes);
  bottom.append(problem);

  const refresh = () => {
    const count = picked.size;
    submit.set_sensitive(count > 0);
    title.set_subtitle(
      count === 0 ? '' : fmt(_n('{count} selected', '{count} selected', count), { count: String(count) }),
    );
  };
  const fill = () => {
    shown = filterRows(rows, search.get_text());
    model.splice(
      0,
      model.get_n_items(),
      shown.map((row) => row.key),
    );
    stack.set_visible_child_name(shown.length > 0 ? 'list' : 'empty');
  };

  list.connect('activate', (_l, position) => {
    const pick = shown[position];
    if (!pick) return;
    if (!picked.delete(pick.key)) picked.set(pick.key, pick);
    checks.get(pick.key)?.set_active(picked.has(pick.key));
    refresh();
  });
  submit.connect('clicked', () => {
    const chosen = [...picked.values()].flatMap((pick) =>
      rulesForChat(pick.chat, read.value(), write.value()),
    );
    const result = onEdit(setRules(chosen));
    if (result.ok) {
      dialog.close();
      return;
    }
    problem.set_label(errorText(result.error, result.detail));
    problem.set_visible(true);
  });
  search.connect('search-changed', fill);

  const view = new Adw.ToolbarView({ bottomBarStyle: Adw.ToolbarStyle.RAISED });
  view.add_top_bar(header);
  view.add_top_bar(searchBox);
  view.set_content(stack);
  view.add_bottom_bar(bottom);
  dialog.set_child(view);
  fill();
  dialog.present(parent);
  search.grab_focus();
  return dialog;
}
