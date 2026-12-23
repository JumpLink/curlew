/**
 * Unsent text against the real conversation view. Run under `scripts/headless-run` (needs a display):
 * `gjsify run dist/chat-drafts-gtk.gjs.mjs`.
 *
 * Checks what the pure tests cannot: the text goes with its chat when another one opens and comes back
 * with it, the picked network too, a live rebuild keeps what is typed, and a sent message leaves none.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';
import Gtk from 'gi://Gtk?version=4.0';

import { NO_THREAD_CAPABILITIES } from '@curlew/protocol';

import type { ListEntry } from '../../src/window/conversation-list-model.ts';

// Nothing here may read the person's own settings.
const scratch = mkdtempSync(join(tmpdir(), 'curlew-drafts-'));
for (const name of ['XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME']) process.env[name] = scratch;

const { createConversationView } = await import('../../src/window/conversation-view.ts');
const { createDrafts } = await import('../../src/window/draft-model.ts');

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

const row = (id: string, backend: string, members: ListEntry[] = []): ListEntry =>
  ({
    id,
    conversationIds: members.length > 0 ? members.map((m) => m.id) : [id],
    backend,
    accountId: `${backend}-1`,
    kind: 'direct',
    title: id,
    target: `to-${id}`,
    members,
    personIds: [],
    pin: null,
    unread: 0,
    lastMessageAt: null,
    classification: 'conversational',
    emailChat: false,
    favourite: false,
    muted: false,
  }) as unknown as ListEntry;
const anna = row('anna', 'signal', [row('anna-signal', 'signal'), row('anna-sms', 'sms')]);
const ben = row('ben', 'telegram');

const drafts = createDrafts(
  new Map(),
  () => {},
  () => {},
);
const sent: string[] = [];
const never = () => Promise.reject(new Error('not used here'));
const view = createConversationView(
  (text) => {
    sent.push(text);
    return new Promise(() => {});
  },
  () => ({ ...NO_THREAD_CAPABILITIES }),
  never,
  never,
  never,
  () => [],
  () => [],
  () => {},
  () => {},
  () => {},
  { nameOf: () => null, open: () => {} },
  drafts,
);
const window = new Adw.Window({ defaultWidth: 420, defaultHeight: 640 });
const nav = new Adw.NavigationView();
nav.add(view.page);
window.set_content(nav);
window.present();

/** The composer's text view: the one a person can type into. */
const entry = (widget: Gtk.Widget = window): Gtk.TextView | null => {
  if (widget instanceof Gtk.TextView && widget.editable) return widget;
  for (let c = widget.get_first_child(); c; c = c.get_next_sibling()) {
    const found = entry(c);
    if (found) return found;
  }
  return null;
};
const typed = (): string => entry()!.buffer.text;
const type = (text: string): void => entry()!.buffer.insert_at_cursor(text, -1);
const none = new Map<string, string>();

const main = async () => {
  view.show(anna, [], none);
  await wait(200);
  type('Hello Anna');
  view.show(ben, [], none);
  await wait(100);
  check(typed(), '', 'another chat opens with an empty composer');
  type('Hi Ben');
  view.show(anna, [], none);
  await wait(100);
  check(typed(), 'Hello Anna', 'the text comes back with its chat');
  view.prefill('', 'sms');
  type('!');
  view.show(ben, [], none);
  check(typed(), 'Hi Ben', 'each chat has its own');
  view.show(anna, [], none);
  check([typed(), drafts.of(anna)?.backend], ['Hello Anna!', 'sms'], 'the picked network comes back too');
  type('?');
  view.show(anna, [], none, true);
  check(typed(), 'Hello Anna!?', 'a rebuild of the open chat keeps what is typed');
  view.prefill('From a link');
  check(typed(), 'Hello Anna!?\nFrom a link', 'the text of a link goes below it');
  entry()!.buffer.set_text('Bye', -1);
  const input = entry()!;
  let host: Gtk.Widget | null = input;
  // The `submit` signal sits on the composer entry around the text view.
  while (host && !(host.constructor as { name: string }).name.includes('Entry')) host = host.get_parent();
  (host as unknown as { emit(name: string, text: string): void } | null)?.emit('submit', 'Bye');
  await wait(100);
  check([sent, typed(), drafts.of(anna)], [['Bye'], '', null], 'a sent message leaves no draft');
};

// No main loop of its own: after a top-level `await` GJS runs one, and a nested one would stop promises.
try {
  await main();
} catch (error) {
  console.log(`FAIL ${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`);
  failed++;
}
console.log(failed === 0 ? 'chat-drafts-gtk: all good' : `chat-drafts-gtk: ${failed} failed`);
window.destroy();
process.exit(failed === 0 ? 0 : 1);
