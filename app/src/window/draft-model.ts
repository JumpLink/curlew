/**
 * The unsent text of every chat while the window runs. Pure: `save` is the index, given by the caller.
 * What is typed counts at once; it is written a moment after the last key, and on `flush`.
 */

import type { ChatDraft } from '@curlew/store';

import { _, fmt } from '@curlew/protocol';

import { type ListEntry, oneLine } from './conversation-list-model.ts';

/** A row stands for several chats once people are merged; a draft of any of them is the row's. */
type Chat = Pick<ListEntry, 'id' | 'conversationIds'>;

export interface Drafts {
  of(chat: Chat): ChatDraft | null;
  set(chat: Chat, draft: ChatDraft | null): void;
  /** Write what is not written yet. */
  flush(): void;
}

const idsOf = (chat: Chat): string[] => (chat.conversationIds.length > 0 ? chat.conversationIds : [chat.id]);

export function createDrafts(
  stored: Map<string, ChatDraft>,
  save: (ids: readonly string[], draft: ChatDraft | null) => void,
  /** Runs `write` after the typing pauses; a later call replaces an earlier one. */
  later: (write: () => void) => void,
): Drafts {
  const unsaved = new Map<string, readonly string[]>();
  const of = (chat: Chat): ChatDraft | null => {
    for (const id of idsOf(chat)) {
      const draft = stored.get(id);
      if (draft) return draft;
    }
    return null;
  };
  const flush = (): void => {
    for (const [key, ids] of unsaved) {
      try {
        save(ids, stored.get(key) ?? null);
        unsaved.delete(key);
      } catch {
        // The index is busy: the text stays here and the next write takes it along.
      }
    }
  };
  return {
    of,
    set(chat, draft) {
      const next = draft === null || draft.text.trim() === '' ? null : draft;
      const before = of(chat);
      if (next === null && before === null) return;
      if (
        next?.text === before?.text &&
        next?.backend === before?.backend &&
        next?.accountId === before?.accountId
      )
        return;
      const ids = idsOf(chat);
      for (const id of ids) stored.delete(id);
      if (next) stored.set(ids[0]!, next);
      unsaved.set(ids[0]!, ids);
      later(flush);
    },
    flush,
  };
}

/** The rows with the draft in place of the newest message, as the list shows them. */
export function withDrafts(entries: readonly ListEntry[], drafts: Pick<Drafts, 'of'>): ListEntry[] {
  return entries.map((entry) => {
    const draft = drafts.of(entry);
    if (!draft) return entry;
    const line = fmt(_('Draft: {text}'), { text: oneLine(draft.text) });
    return { ...entry, preview: line, draft: line };
  });
}

/** What an `sms:` link leaves in the composer: its text, below anything the person had already typed. */
export function prefilled(typed: string, text: string): string {
  if (text === '' || typed.trim() === text.trim()) return typed;
  return typed.trim() === '' ? text : `${typed.trimEnd()}\n${text}`;
}
