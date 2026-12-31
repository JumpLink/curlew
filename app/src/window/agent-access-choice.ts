/** The words and the segmented control for "allow, ask, deny", shared by the rules page and its dialogs. */

import Adw from 'gi://Adw?version=1';
import Gtk from 'gi://Gtk?version=4.0';
import { _, _p, fmt } from '@curlew/protocol';

import { type Choice, CHOICES, type EditError } from './agent-access-model.ts';

export function choiceLabel(choice: Choice): string {
  switch (choice) {
    case 'allow':
      return _p('access mode', 'Allow');
    case 'ask':
      // TRANSLATORS: the four access modes share one line of a 360 px window. Keep them short.
      return _p('access mode', 'Ask');
    case 'deny':
      return _p('access mode', 'Deny');
    default:
      return _p('access mode', 'Not set');
  }
}

/** What the rules of a chat say, in one line. */
export function modesText(modes: { read: Choice; write: Choice }): string {
  return fmt(_('Read: {read} · Write: {write}'), {
    read: choiceLabel(modes.read),
    write: choiceLabel(modes.write),
  });
}

export function errorText(error: EditError, detail?: string): string {
  switch (error) {
    case 'write-needs-read':
      return _('A conversation an agent may write to is one it may read. Allow reading first.');
    case 'needs-mode':
      return _('A rule needs a mode for reading or for writing.');
    case 'duplicate':
      return _('There is already a rule for this account and contact.');
    case 'missing':
      return _('That rule is gone — the list was updated.');
    case 'migrated':
      return _('This rule comes from an old send grant. Change a mode to make it a rule of its own.');
    default:
      return detail ? fmt(_('That rule is not valid: {detail}'), { detail }) : _('That rule is not valid.');
  }
}

export interface ChoiceRow {
  row: Adw.PreferencesRow;
  value(): Choice;
  onChange(handler: () => void): void;
}

/**
 * A segmented control (docs/design/ui.md): four fixed options all visible at once. The title sits
 * above it, not beside it, and every option is as wide as its word, so the row fits a 360 px window.
 */
export function choiceRow(title: string, selected: Choice): ChoiceRow {
  const group = new Adw.ToggleGroup({ homogeneous: false });
  for (const choice of CHOICES) group.add(new Adw.Toggle({ name: choice, label: choiceLabel(choice) }));
  group.set_active_name(selected);
  const heading = new Gtk.Label({ label: title, xalign: 0 });
  heading.add_css_class('caption-heading');
  const box = new Gtk.Box({
    orientation: Gtk.Orientation.VERTICAL,
    spacing: 6,
    marginTop: 8,
    marginBottom: 8,
    marginStart: 12,
    marginEnd: 12,
  });
  box.append(heading);
  box.append(group);
  const row = new Adw.PreferencesRow({ title, activatable: false });
  row.set_child(box);
  return {
    row,
    value: () => (group.get_active_name() as Choice | null) ?? 'unset',
    onChange: (handler) => group.connect('notify::active-name', handler),
  };
}
