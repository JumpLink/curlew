import { describe, expect, it } from '@gjsify/unit';

import type { ChatDraft } from '@curlew/store';
import { entryRowKey, isDraftShown, type ListEntry } from '../../../src/window/conversation-list-model.ts';
import { createDrafts, prefilled, withDrafts } from '../../../src/window/draft-model.ts';

const draft = (text: string, backend = 'signal'): ChatDraft => ({ text, backend, accountId: `${backend}-1` });
const chat = (id: string, conversationIds: string[] = [id]) => ({ id, conversationIds });

/** Drafts whose writes are kept by hand: `pause()` is the moment the typing stops. */
function setup(stored = new Map<string, ChatDraft>()) {
  const saved: Array<[string, string | null]> = [];
  let write: (() => void) | null = null;
  let busy = false;
  const drafts = createDrafts(
    stored,
    (ids, d) => {
      if (busy) throw new Error('database is locked');
      saved.push([ids.join('+'), d?.text ?? null]);
    },
    (run) => {
      write = run;
    },
  );
  return { drafts, saved, pause: () => write?.(), setBusy: (on: boolean) => (busy = on) };
}

export default async () => {
  await describe('window/draft-model', async () => {
    await it('has what was typed at once, and writes it once when the typing pauses', async () => {
      const { drafts, saved, pause } = setup();
      drafts.set(chat('a'), draft('H'));
      drafts.set(chat('a'), draft('Hello'));
      expect(drafts.of(chat('a'))?.text).toBe('Hello');
      expect(drafts.of(chat('b'))).toBeNull();
      expect(saved).toStrictEqual([]);
      pause();
      drafts.flush();
      expect(saved).toStrictEqual([['a', 'Hello']]);
    });

    await it('removes the draft with the last character, and writes nothing for a chat without one', async () => {
      const { drafts, saved, pause } = setup(new Map([['a', draft('Hello')]]));
      drafts.set(chat('b'), draft(' \n'));
      drafts.set(chat('a'), draft('Hello'));
      pause();
      expect(saved).toStrictEqual([]);
      drafts.set(chat('a'), draft(''));
      expect(drafts.of(chat('a'))).toBeNull();
      pause();
      expect(saved).toStrictEqual([['a', null]]);
    });

    await it('follows the chats of a merged person', async () => {
      const { drafts, saved, pause } = setup(new Map([['b', draft('typed before the merge')]]));
      const merged = chat('person', ['a', 'b']);
      expect(drafts.of(merged)?.text).toBe('typed before the merge');
      drafts.set(merged, draft('and more'));
      expect(drafts.of(chat('b'))).toBeNull();
      expect(drafts.of(chat('a'))?.text).toBe('and more');
      pause();
      expect(saved).toStrictEqual([['a+b', 'and more']]);
    });

    await it('keeps another network as a change, and a busy index for the next write', async () => {
      const { drafts, saved, setBusy } = setup();
      drafts.set(chat('a'), draft('Hello'));
      drafts.set(chat('a'), draft('Hello', 'sms'));
      setBusy(true);
      drafts.flush();
      expect(drafts.of(chat('a'))?.backend).toBe('sms');
      setBusy(false);
      drafts.flush();
      expect(saved).toStrictEqual([['a', 'Hello']]);
    });

    await it('shows the draft in the list row, on one line, and draws the row anew for it', async () => {
      const { drafts } = setup(new Map([['a', draft('\n  See you\nat eight')]]));
      const row = (id: string) =>
        ({ ...chat(id), title: id, preview: 'You: ok', unread: 0, members: [], backend: 'signal' }) as never;
      const [a, b] = withDrafts([row('a'), row('b')], drafts) as [ListEntry, ListEntry];
      expect([a.preview, isDraftShown(a)]).toStrictEqual(['Draft: See you', true]);
      expect([b.preview, isDraftShown(b)]).toStrictEqual(['You: ok', false]);
      const key = (e: ListEntry) => entryRowKey(e, new Map(), false, false);
      expect(key(a)).not.toBe(key({ ...a, draft: undefined }));
      // A search puts the line it found there instead.
      expect(isDraftShown({ ...a, preview: 'found here' })).toBe(false);
    });

    await it('puts the text of a link below what was typed, and never in place of it', async () => {
      expect(prefilled('', 'Code 1')).toBe('Code 1');
      expect(prefilled('Hello ', 'Code 1')).toBe('Hello\nCode 1');
      expect(prefilled('Code 1', 'Code 1')).toBe('Code 1');
      expect(prefilled('Hello', '')).toBe('Hello');
    });
  });
};
