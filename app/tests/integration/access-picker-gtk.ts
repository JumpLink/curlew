/**
 * The dialog that picks chats for an agent, driven like a person would. All data is synthetic. Run
 * under `scripts/headless-run` (needs a display): `gjsify run dist/access-picker-gtk.gjs.mjs`.
 */

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import type { AgentAccessPolicy } from '../../src/core/agent-access.ts';
import type { RuleView } from '../../src/window/agent-access-model.ts';
import { presentChatPicker } from '../../src/window/agent-access-picker.ts';
import type { ListEntry } from '../../src/window/conversation-list-model.ts';

Adw.init();
let failed = 0;
const check = (got: unknown, wanted: unknown, what: string) => {
  const ok = JSON.stringify(got) === JSON.stringify(wanted);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `: ${JSON.stringify(got)}`}`);
  if (!ok) failed++;
};
const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => (resolve(), GLib.SOURCE_REMOVE));
  });
/** Wait until `ready`, for ten seconds at most: a busy computer shows the dialog later. */
const until = async (ready: () => boolean) => {
  for (let i = 0; i < 200 && !ready(); i++) await wait(50);
};
const all = <T extends Gtk.Widget>(root: Gtk.Widget, ok: (w: Gtk.Widget) => boolean, into: T[] = []): T[] => {
  if (ok(root)) into.push(root as T);
  for (let child = root.get_first_child(); child; child = child.get_next_sibling()) all(child, ok, into);
  return into;
};
const chat = (n: number, over: Partial<ListEntry> = {}): ListEntry => ({
  id: `signal:signal-1:p${n}`,
  conversationIds: [`signal:signal-1:p${n}`],
  title: `Person ${n}`,
  backend: 'signal',
  accountId: 'signal-1',
  kind: 'direct',
  unread: 0,
  lastMessageAt: null,
  target: `aci-${n}`,
  emailChat: false,
  room: null,
  members: [],
  personIds: [`p${n}`],
  manual: false,
  pin: null,
  people: [{ name: `Person ${n}`, addresses: [`aci-${n}`] }],
  ...over,
});
const club = chat(0, {
  id: 'club',
  conversationIds: ['club'],
  title: 'Book <club>',
  kind: 'group',
  target: 'group:club',
});
const entries = [club, ...Array.from({ length: 3000 }, (_v, i) => chat(i + 1))];
const rules: RuleView[] = [
  { account: 'signal-1', contact: 'aci-1', read: 'allow', write: 'ask', migrated: false },
];

const window = new Adw.Window({ defaultWidth: 360, defaultHeight: 740, content: new Gtk.Box() });
window.present();
let policy: AgentAccessPolicy = { askWithoutRule: true, rules: [] };
const started = GLib.get_monotonic_time();
const dialog = presentChatPicker(window, entries, new Map([['signal-1', 'Robin']]), rules, (edit) => {
  const result = edit(policy);
  if (result.ok) policy = result.policy;
  return result;
});
console.log(`     3001 chats open in ${Math.round((GLib.get_monotonic_time() - started) / 1000)} ms`);

/** The words of every row on screen, line by line. */
const rows = () =>
  all<Gtk.CheckButton>(dialog, (w) => w instanceof Gtk.CheckButton && w.get_mapped()).map((box) =>
    all<Gtk.Label>(
      box.get_parent()!,
      (w) => w instanceof Gtk.Label && w.get_mapped() && w.get_ancestor(Adw.Avatar.$gtype) === null,
    ).map((label) => label.get_label()),
  );
await until(() => rows().length > 3);
await wait(300); // the dialog slides in, and its labels get their final width
const list = all<Gtk.ListView>(dialog, (w) => w instanceof Gtk.ListView)[0];
const boxes = () =>
  all<Gtk.CheckButton>(dialog, (w) => w instanceof Gtk.CheckButton && w.get_mapped()).map((b) =>
    b.get_active(),
  );
const add = all<Gtk.Button>(dialog, (w) => w instanceof Gtk.Button && w.get_label() === 'Add')[0];
const cut = all<Gtk.Label>(dialog, (w) => w instanceof Gtk.Label && w.get_mapped())
  .filter((label) => label.get_layout().is_ellipsized())
  .map((label) => label.get_label());
check(cut, [], 'no word is cut off at 360 px');
check(rows()[0][0], 'Book <club>', 'a name is shown as text, not as markup');
check(
  rows()[1],
  ['Person 1', 'Signal · Robin', 'Read: Allow · Write: Ask'],
  'a row says what is allowed now',
);
check(add.get_sensitive(), false, 'nothing can be added before a chat is picked');

list.emit('activate', 0);
list.emit('activate', 2);
list.emit('activate', 3);
list.emit('activate', 3);
await wait(100);
check(
  [...boxes().slice(0, 4), add.get_sensitive()],
  [true, false, true, false, true],
  'a second tap takes the pick back',
);

const search = all<Gtk.SearchEntry>(dialog, (w) => w instanceof Gtk.SearchEntry)[0];
search.set_text('person 2999');
await until(() => rows().length === 1);
check(
  rows().map((row) => row[0]),
  ['Person 2999'],
  'the search finds a person by name',
);
check(boxes(), [false], 'a row used again shows its own state');
list.emit('activate', 0);
search.set_text('');
await until(() => rows().length > 3);
check(boxes().slice(0, 3), [true, false, true], 'the picks outlive a search');

const toggles = all<Adw.ToggleGroup>(dialog, (w) => w instanceof Adw.ToggleGroup);
toggles[1].set_active_name('ask');
add.emit('clicked');
await until(() => !dialog.get_mapped());
check(
  policy.rules,
  [
    { account: 'signal-1', conversation: 'club', read: 'allow' },
    { account: 'signal-1', contact: 'group:club', read: 'allow', write: 'ask' },
    { account: 'signal-1', contact: 'aci-2', read: 'allow', write: 'ask' },
    { account: 'signal-1', contact: 'aci-2999', read: 'allow', write: 'ask' },
  ],
  'one rule per person, and for the group one to read and one to write',
);
check(dialog.get_mapped(), false, 'the dialog is closed');
window.destroy();
console.log(failed === 0 ? 'access-picker: all good' : `access-picker: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
