/**
 * What a person can be sent, over every network that reaches them (ADR 0028 §7): the answer of
 * `messaging_capabilities` for one conversation. It is read from the same row the window shows, so
 * an agent sees what the window would offer: a paused account, a switched-off protocol and a
 * network without a known address are absent, and a pinned person has only the pinned network.
 */

import { existsSync } from 'node:fs';
import {
  NEW_CONTENT_FEATURES,
  NO_THREAD_CAPABILITIES,
  type ThreadCapabilities,
  type ThreadFeature,
  threadCapabilitiesOf,
} from '@curlew/protocol';
import { configPath, indexDbPath, openIndexDb } from '@curlew/store';

import { backendsList } from '../core/actions/backends.ts';
import { loadConfig } from '../core/config.ts';
import { readEntries } from './conversation-entries.ts';
import { type ListEntry, protocolChoices, singleChoice, threadFactsOf } from './conversation-list-model.ts';
import { trustRank } from './conversation-model.ts';

/** One network that reaches the person, with what `send_message` needs to use it. */
export interface PersonCarrier {
  protocol: string;
  account: string;
  to: string;
  can: ThreadCapabilities;
}

export interface PersonCapabilities {
  /** Every conversation of this person, the one asked for included. */
  conversationIds: string[];
  /** The only protocol the person may be written to on, or null. Another one is refused. */
  pinnedTo: string | null;
  /** The most trusted network first, the order in which the window borrows a feature. */
  carriers: PersonCarrier[];
  /** Per new-content feature, the protocols that carry it to this person. Empty: nobody can. */
  newContent: Partial<Record<ThreadFeature, string[]>>;
}

export function personCapabilitiesOfEntry(
  entry: ListEntry,
  capabilitiesOf: (backend: string) => Parameters<typeof threadCapabilitiesOf>[0] | undefined,
): PersonCapabilities {
  const single = singleChoice(entry);
  const choices = entry.members.length > 0 ? protocolChoices(entry) : single ? [single] : [];
  const carriers = choices
    .map(({ backend, accountId, target }) => {
      const upper = capabilitiesOf(backend);
      return {
        protocol: backend,
        account: accountId,
        to: target,
        can: upper
          ? threadCapabilitiesOf(upper, threadFactsOf(entry, backend))
          : { ...NO_THREAD_CAPABILITIES },
      };
    })
    .sort((a, b) => trustRank(a.protocol) - trustRank(b.protocol));
  const newContent: PersonCapabilities['newContent'] = {};
  for (const feature of NEW_CONTENT_FEATURES)
    newContent[feature] = [...new Set(carriers.filter((c) => c.can[feature]).map((c) => c.protocol))];
  return { conversationIds: [...entry.conversationIds], pinnedTo: entry.pin, carriers, newContent };
}

export function personCapabilities(
  conversationId: string,
  dbPath = indexDbPath(),
  cfgPath = configPath(),
): PersonCapabilities {
  const missing = `no conversation with id ${conversationId} — conversations_list shows them`;
  if (!existsSync(dbPath)) throw new Error(missing);
  const db = openIndexDb(dbPath);
  let entry: ListEntry | undefined;
  try {
    entry = readEntries(db, loadConfig(cfgPath)).find((e) => e.conversationIds.includes(conversationId));
  } finally {
    db.close();
  }
  if (!entry) throw new Error(missing);
  const { backends } = backendsList(cfgPath);
  return personCapabilitiesOfEntry(entry, (name) => backends.find((b) => b.name === name)?.capabilities);
}
