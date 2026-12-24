import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@gjsify/unit';
import {
  type BackendCapabilities,
  threadCapabilitiesOf,
  XMPP_CORRECT_NS,
  XMPP_REACTIONS_NS,
} from '@curlew/protocol';

import { BUILTIN_PLUGINS } from '../../../src/core/backends/builtin.ts';
import { defaultConfig, saveConfig } from '../../../src/core/config.ts';
import { openIndex } from '../../../src/core/actions/index-sync.ts';
import { type ListEntry, mergePeople, threadFactsOf } from '../../../src/window/conversation-list-model.ts';
import { personCapabilities, personCapabilitiesOfEntry } from '../../../src/window/person-capabilities.ts';

/** What an agent learns about a person's networks (ADR 0028 §7). All data is synthetic. */

const chat = (backend: string, target: string | null, over: Partial<ListEntry> = {}): ListEntry => ({
  id: `${backend}-chat`,
  conversationIds: [`${backend}-chat`],
  title: 'Anna E.',
  backend,
  accountId: `${backend}-own`,
  kind: 'direct',
  unread: 0,
  lastMessageAt: null,
  target,
  emailChat: false,
  room: null,
  members: [],
  personIds: ['p-anna'],
  manual: false,
  pin: null,
  ...over,
});

const manifests = (name: string): BackendCapabilities | undefined =>
  BUILTIN_PLUGINS.find((p) => p.manifest.name === name)?.manifest.capabilities;
const of = (entry: ListEntry) => personCapabilitiesOfEntry(entry, manifests);

export default async () => {
  await describe('personCapabilitiesOfEntry', async () => {
    await it('offers files over the capable network of a person whose other one has none', async () => {
      const [row] = mergePeople([chat('sms', '+491510000000'), chat('signal', 'aci-1')]);
      const person = of(row!);
      expect(person.conversationIds.sort().join()).toBe('signal-chat,sms-chat');
      expect(person.carriers.map((c) => `${c.protocol} ${c.account} ${c.to}`).join()).toBe(
        'signal signal-own aci-1,sms sms-own +491510000000',
      );
      expect(person.newContent).toStrictEqual({ attachments: ['signal'], voiceNotes: ['signal'] });
    });

    await it('names every capable network, the most trusted first', async () => {
      const [row] = mergePeople([chat('whatsapp', '1@lid'), chat('telegram', '42'), chat('signal', 'aci-1')]);
      expect(of(row!).newContent.attachments?.join()).toBe('signal,telegram,whatsapp');
    });

    await it('says nobody can when only SMS reaches the person', async () => {
      const person = of(chat('sms', '+491510000000'));
      expect(person.carriers.length).toBe(1);
      expect(person.newContent).toStrictEqual({ attachments: [], voiceNotes: [] });
    });

    await it('keeps a pinned person on the pinned network', async () => {
      const [row] = mergePeople([chat('sms', '+491510000000'), chat('signal', 'aci-1')], [], {
        'p-anna': 'sms',
      });
      const person = of(row!);
      expect(person.pinnedTo).toBe('sms');
      expect(person.carriers.map((c) => c.protocol).join()).toBe('sms');
      expect(person.newContent.attachments).toStrictEqual([]);
    });

    await it('leaves out a network without a known address', async () => {
      const [row] = mergePeople([chat('sms', '+491510000000'), chat('signal', null)]);
      expect(
        of(row!)
          .carriers.map((c) => c.protocol)
          .join(),
      ).toBe('sms');
    });
  });

  await describe('threadFactsOf', async () => {
    const xmpp = (id: string, peerFeatures?: string[]): ListEntry =>
      chat('xmpp', `${id}@example.org`, {
        id,
        conversationIds: [id],
        ...(peerFeatures ? { peerFeatures } : {}),
      });
    const can = (row: ListEntry) => threadCapabilitiesOf(manifests('xmpp')!, threadFactsOf(row, 'xmpp'));

    await it("keeps what the XMPP peer answered when the person's chats are merged", async () => {
      const [row] = mergePeople([xmpp('a', [XMPP_REACTIONS_NS]), chat('signal', 'aci-1')]);
      expect(can(row!).reactions).toBe(true);
      expect(can(row!).edits).toBe(false);
    });

    await it('with two XMPP accounts counts only what both peers can do', async () => {
      const both = mergePeople([
        xmpp('a', [XMPP_REACTIONS_NS, XMPP_CORRECT_NS]),
        xmpp('b', [XMPP_REACTIONS_NS]),
      ]);
      expect(can(both[0]!).reactions).toBe(true);
      expect(can(both[0]!).edits).toBe(false);
      const oneUnknown = mergePeople([xmpp('a', [XMPP_REACTIONS_NS]), xmpp('b')]);
      expect(can(oneUnknown[0]!).reactions).toBe(false);
    });
  });

  await describe('personCapabilities', async () => {
    await it('reads the person from the index, without a paused account', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-person-'));
      try {
        const [dbPath, cfg] = [join(dir, 'index.db'), join(dir, 'config.json')];
        const db = openIndex(dbPath);
        try {
          db.exec(
            "INSERT INTO participants (id, display_name, contact_uid) VALUES ('p-anna', 'Anna E.', NULL)",
          );
          for (const [backend, kind, value] of [
            ['signal', 'signal', 'aci-1'],
            ['telegram', 'telegram', '42'],
          ]) {
            db.prepare(
              `INSERT INTO conversations (id, backend, account_id, kind, classification, classification_reason)
               VALUES (?, ?, ?, 'direct', 'conversational', 'synthetic')`,
            ).run(`${backend}-chat`, backend, `${backend}-own`);
            db.prepare(
              'INSERT INTO participant_addresses (kind, value, participant_id) VALUES (?, ?, ?)',
            ).run(kind, value, 'p-anna');
            db.prepare(
              'INSERT INTO conversation_participants (conversation_id, participant_id) VALUES (?, ?)',
            ).run(`${backend}-chat`, 'p-anna');
          }
        } finally {
          db.close();
        }
        const config = defaultConfig();
        saveConfig(config, cfg);
        expect(
          personCapabilities('telegram-chat', dbPath, cfg)
            .carriers.map((c) => `${c.protocol}:${c.to}`)
            .join(),
        ).toBe('signal:aci-1,telegram:42');
        saveConfig({ ...config, disabledAccounts: ['signal/signal-own'] }, cfg);
        expect(
          personCapabilities('telegram-chat', dbPath, cfg)
            .carriers.map((c) => c.protocol)
            .join(),
        ).toBe('telegram');
        expect(() => personCapabilities('nobody', dbPath, cfg)).toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
};
