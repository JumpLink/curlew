/**
 * The "Agent access" page (ADR 0009, step 5): the widgets only. What is shown and every edit are
 * in `agent-access-model.ts`; the file is touched by the caller through `onEdit`.
 *
 * Plain Adw widgets: a switch row for `askWithoutRule`, one preferences group per account with an
 * expander row per rule (read and write as `Adw.ToggleGroup`), and an `Adw.Dialog` to add a rule. The page never writes anything itself
 * and never refreshes itself after an edit — the caller reloads the file and calls `show` again,
 * which is also what an external change does.
 */

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';
import { _, fmt } from '@curlew/protocol';

import {
  type AccountView,
  type EditResult,
  type PolicyEdit,
  type RuleView,
  addRule,
  removeRule,
  ruleTitle,
  setAskWithoutRule,
  setSendFilesUnasked,
  setMode,
} from './agent-access-model.ts';
import { choiceLabel, choiceRow, errorText, modesText } from './agent-access-choice.ts';
import { presentChatPicker } from './agent-access-picker.ts';
import { type ChatOfRule, chatsByScope, scopeId } from './agent-access-picker-model.ts';
import { showPicture } from './contact-picture.ts';
import { avatarSeed, type ListEntry } from './conversation-list-model.ts';

export interface KnownAccount {
  id: string;
  label: string;
}

export interface PageState {
  askWithoutRule: boolean;
  sendFilesUnasked: boolean;
  groups: AccountView[];
  /** Accounts the enabled backends report, for the add dialog's picker. */
  accounts: KnownAccount[];
  /** The conversation list, for names, pictures and the picker; empty until it is read. */
  entries: readonly ListEntry[];
}

export interface AgentAccessPage {
  widget: Gtk.Widget;
  show(state: PageState): void;
  /** Open the chat picker, as the button does; nothing happens before the conversations are read. */
  chooseChats(): void;
  /** The config could not be read: say so instead of showing rules that are not there. */
  showError(message: string): void;
}

/** The kinds a rule decides. A group is read by its conversation rule and written to by its address. */
function kindsOf(rule: RuleView, chat: ChatOfRule | undefined): ReadonlyArray<'read' | 'write'> {
  if (rule.conversation !== undefined) return ['read'];
  return chat?.chat.kind === 'group' ? ['write'] : ['read', 'write'];
}

function modeLine(rule: RuleView, kinds: ReadonlyArray<'read' | 'write'>): string {
  if (kinds.length === 1) {
    return kinds[0] === 'read'
      ? fmt(_('Read: {read}'), { read: choiceLabel(rule.read) })
      : fmt(_('Write: {write}'), { write: choiceLabel(rule.write) });
  }
  return modesText(rule);
}

export function createAgentAccessPage(
  onEdit: (edit: PolicyEdit) => EditResult,
  toast: (title: string) => void,
  parent: () => Gtk.Window | null,
): AgentAccessPage {
  const column = new Gtk.Box({ orientation: Gtk.Orientation.VERTICAL, spacing: 24 });
  const clamp = new Adw.Clamp({
    maximumSize: 640,
    marginTop: 12,
    marginBottom: 24,
    marginStart: 12,
    marginEnd: 12,
  });
  clamp.set_child(column);
  const scroller = new Gtk.ScrolledWindow({ hscrollbarPolicy: Gtk.PolicyType.NEVER, vexpand: true });
  scroller.set_child(clamp);

  // Rebuilding the lists would collapse every row the person opened; the keys survive a rebuild.
  const expanded = new Set<string>();
  let accounts: KnownAccount[] = [];
  let entries: readonly ListEntry[] = [];
  let chats = new Map<string, ChatOfRule>();
  let rules: RuleView[] = [];
  // Set while the widgets are filled from the file, so setting a value is not mistaken for an edit.
  let filling = false;
  let parts: Gtk.Widget[] = [];

  const apply = (edit: PolicyEdit): boolean => {
    const result = onEdit(edit);
    if (!result.ok) toast(errorText(result.error, result.detail));
    return result.ok;
  };

  const clear = () => {
    for (const part of parts) column.remove(part);
    parts = [];
  };
  const add = (widget: Gtk.Widget) => {
    column.append(widget);
    parts.push(widget);
  };

  const ruleRow = (rule: RuleView): Adw.ExpanderRow => {
    const key = scopeId(rule);
    const chat = chats.get(key);
    const kinds = kindsOf(rule, chat);
    const groupTitle = (title: string): string => fmt(_('Group: {title}'), { title });
    const title =
      chat?.chat.kind === 'group'
        ? groupTitle(rule.name ?? chat.person.title)
        : ruleTitle(rule, _('Whole account'), groupTitle);
    // The title is markup, and it holds a name somebody else chose.
    const row = new Adw.ExpanderRow({
      title: GLib.markup_escape_text(title, -1),
      subtitle: modeLine(rule, kinds),
      expanded: expanded.has(key),
    });
    if (rule.contact !== undefined || rule.conversation !== undefined) {
      const seed = chat === undefined ? (rule.name ?? '') : avatarSeed(chat.person);
      const avatar = new Adw.Avatar({ size: 32, text: seed, showInitials: seed !== '' });
      if (chat !== undefined) showPicture(avatar, chat.person);
      row.add_prefix(avatar);
    }
    row.connect('notify::expanded', () => {
      if (filling) return;
      if (row.get_expanded()) expanded.add(key);
      else expanded.delete(key);
    });
    if (!rule.migrated) {
      const remove = Gtk.Button.new_from_icon_name('user-trash-symbolic');
      remove.set_valign(Gtk.Align.CENTER);
      remove.add_css_class('flat');
      remove.set_tooltip_text(_('Remove this rule'));
      remove.connect('clicked', () => {
        apply(removeRule(rule));
      });
      row.add_suffix(remove);
    }
    if (rule.migrated) {
      row.add_row(
        new Adw.ActionRow({
          title: _('From an old send grant'),
          subtitle: _(
            'Changing a mode makes this a rule of its own. The grant stays in your configuration, and removing the rule brings this one back.',
          ),
          focusable: false,
        }),
      );
    }
    for (const kind of kinds) {
      const combo = choiceRow(kind === 'read' ? _('Read messages') : _('Send messages'), rule[kind]);
      combo.onChange(() => {
        if (filling) return;
        apply(setMode(rule, kind, combo.value()));
      });
      row.add_row(combo.row);
    }
    return row;
  };

  /** A rule for a whole account, or for an address no chat exists with yet. */
  const showAddressDialog = () => {
    const dialog = new Adw.Dialog({ title: _('Add a rule'), contentWidth: 420 });
    const group = new Adw.PreferencesGroup();

    let accountCombo: Adw.ComboRow | null = null;
    let accountEntry: Adw.EntryRow | null = null;
    if (accounts.length > 0) {
      accountCombo = new Adw.ComboRow({
        title: _('Account'),
        model: Gtk.StringList.new(accounts.map((a) => a.label)),
      });
      group.add(accountCombo);
    } else {
      accountEntry = new Adw.EntryRow({ title: _('Account id') });
      group.add(accountEntry);
    }
    const contact = new Adw.EntryRow({ title: _('Contact address (empty = the whole account)') });
    const read = choiceRow(_('Read messages'), 'allow');
    const write = choiceRow(_('Send messages'), 'ask');
    for (const row of [contact, read.row, write.row]) group.add(row);

    const problem = new Gtk.Label({ wrap: true, xalign: 0, visible: false });
    problem.add_css_class('error');

    const cancel = Gtk.Button.new_with_label(_('Cancel'));
    cancel.connect('clicked', () => dialog.close());
    const submit = Gtk.Button.new_with_label(_('Add'));
    submit.add_css_class('suggested-action');
    submit.connect('clicked', () => {
      const account = accountCombo
        ? (accounts[accountCombo.get_selected()]?.id ?? '')
        : (accountEntry?.get_text() ?? '');
      const readChoice = read.value();
      const writeChoice = write.value();
      const result = onEdit(
        addRule({
          account,
          contact: contact.get_text(),
          ...(readChoice !== 'unset' ? { read: readChoice } : {}),
          ...(writeChoice !== 'unset' ? { write: writeChoice } : {}),
        }),
      );
      if (result.ok) {
        dialog.close();
        return;
      }
      problem.set_label(errorText(result.error, result.detail));
      problem.set_visible(true);
    });

    const header = new Adw.HeaderBar({ showStartTitleButtons: false, showEndTitleButtons: false });
    header.pack_start(cancel);
    header.pack_end(submit);
    const body = new Gtk.Box({
      orientation: Gtk.Orientation.VERTICAL,
      spacing: 12,
      marginTop: 12,
      marginBottom: 24,
      marginStart: 12,
      marginEnd: 12,
    });
    body.append(group);
    body.append(problem);
    const toolbar = new Adw.ToolbarView();
    toolbar.add_top_bar(header);
    toolbar.set_content(body);
    dialog.set_child(toolbar);
    dialog.set_default_widget(submit);
    dialog.present(parent());
  };

  const chooseChats = () => {
    if (entries.length === 0) return;
    const labels = new Map(accounts.map((a) => [a.id, a.label]));
    presentChatPicker(parent(), entries, labels, rules, onEdit);
  };

  return {
    widget: scroller,
    chooseChats,
    showError(message) {
      clear();
      const status = new Adw.StatusPage({
        iconName: 'dialog-warning-symbolic',
        title: _('The configuration could not be read'),
        description: message,
      });
      add(status);
    },
    show(state) {
      filling = true;
      clear();
      accounts = state.accounts;
      entries = state.entries;
      chats = chatsByScope(entries);
      rules = state.groups.flatMap((group) => [...group.contacts, ...group.conversations]);

      const general = new Adw.PreferencesGroup({
        description: _(
          'Your own commands and this window are never restricted, and your own addresses are always allowed. These rules decide what an AI agent may read and send.',
        ),
      });
      const ask = new Adw.SwitchRow({
        title: _('Ask when no rule applies'),
        subtitle: _('Off: an agent request without a rule is refused without asking'),
        active: state.askWithoutRule,
      });
      ask.connect('notify::active', () => {
        if (filling) return;
        apply(setAskWithoutRule(ask.get_active()));
      });
      general.add(ask);
      const files = new Adw.SwitchRow({
        title: _('Send files without asking'),
        subtitle: _('Off: an agent that sends files is always asked first, even where a rule allows sending'),
        active: state.sendFilesUnasked,
      });
      files.connect('notify::active', () => {
        if (filling) return;
        apply(setSendFilesUnasked(files.get_active()));
      });
      general.add(files);
      add(general);

      // Above the rules: with a hundred of them the buttons below would be out of reach.
      const buttons = new Gtk.Box({
        orientation: Gtk.Orientation.VERTICAL,
        spacing: 12,
        halign: Gtk.Align.CENTER,
      });
      const pick = Gtk.Button.new_with_label(_('Choose chats…'));
      pick.add_css_class('pill');
      pick.add_css_class('suggested-action');
      // The conversations are read after the rules are shown; the button must not appear then and move them.
      pick.set_sensitive(entries.length > 0);
      pick.connect('clicked', chooseChats);
      buttons.append(pick);
      const other = Gtk.Button.new_with_label(_('Whole account or address…'));
      other.add_css_class('flat');
      other.connect('clicked', showAddressDialog);
      buttons.append(other);
      add(buttons);

      for (const account of state.groups) {
        const group = new Adw.PreferencesGroup({ title: account.label });
        if (account.label !== account.account) group.set_description(account.account);
        if (account.whole) group.add(ruleRow(account.whole));
        for (const contact of account.contacts) group.add(ruleRow(contact));
        for (const conversation of account.conversations) group.add(ruleRow(conversation));
        add(group);
      }
      if (state.groups.length === 0) {
        const none = new Gtk.Label({ label: _('No rules yet'), wrap: true });
        none.add_css_class('dim-label');
        add(none);
      }
      filling = false;
    },
  };
}
