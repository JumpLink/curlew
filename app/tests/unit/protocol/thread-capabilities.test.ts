import { describe, expect, it } from '@gjsify/unit';

import {
  chatFlagSupportOf,
  NO_THREAD_CAPABILITIES,
  NEW_CONTENT_FEATURES,
  personCapabilitiesOf,
  PINNED_FEATURES,
  THREAD_FEATURES,
  threadCan,
  threadCapabilitiesOf,
  upperBoundOf,
  type BackendCapabilities,
  type ThreadFacts,
} from '@curlew/protocol';

import { BUILTIN_PLUGINS } from '../../../src/core/backends/builtin.ts';

// The per-thread layer of ADR 0015: the manifest is the upper bound, the thread only narrows it.

const manifestOf = (name: string): BackendCapabilities =>
  BUILTIN_PLUGINS.find((p) => p.manifest.name === name)!.manifest.capabilities;

const chatty: BackendCapabilities = {
  ...manifestOf('mail'),
  reactions: true,
  editsOwn: true,
  deletesOwn: true,
  readReceipts: true,
  replies: true,
};

export default async () => {
  await describe('thread capabilities', async () => {
    await it('maps every manifest flag to its thread feature', async () => {
      expect(upperBoundOf(manifestOf('telegram'))).toStrictEqual({
        reactions: true,
        edits: true,
        deletes: true,
        replies: true,
        attachments: true,
        readReceipts: false,
        voiceNotes: true,
        locations: true,
        descriptions: false,
      });
      expect(upperBoundOf(manifestOf('fediverse')).descriptions).toBe(true);
    });

    await it('offers voice notes on every chat protocol and in a Delta Chat mail thread only', async () => {
      expect(threadCan(chatty, { backend: 'mail', emailChat: true }, 'voiceNotes')).toBe(true);
      expect(threadCan(chatty, { backend: 'mail', emailChat: false }, 'voiceNotes')).toBe(false);
      for (const backend of ['telegram', 'signal', 'whatsapp', 'matrix', 'xmpp']) {
        expect(threadCan(manifestOf(backend), { backend }, 'voiceNotes')).toBe(true);
      }
    });

    await it('offers chat features in a mail thread whose peer sent Chat-Version', async () => {
      const facts: ThreadFacts = { backend: 'mail', emailChat: true };
      expect(threadCan(chatty, facts, 'reactions')).toBe(true);
      expect(threadCan(chatty, facts, 'edits')).toBe(true);
      expect(threadCan(chatty, facts, 'deletes')).toBe(true);
      expect(threadCan(chatty, facts, 'readReceipts')).toBe(true);
    });

    await it('offers none of them in an ordinary mail thread', async () => {
      const result = threadCapabilitiesOf(chatty, { backend: 'mail', emailChat: false });
      expect(result.reactions).toBe(false);
      expect(result.edits).toBe(false);
      expect(result.deletes).toBe(false);
      expect(result.readReceipts).toBe(false);
      expect(result.attachments).toBe(true);
    });

    await it('never exceeds the manifest, even for a marked peer', async () => {
      const result = threadCapabilitiesOf(manifestOf('mail'), { backend: 'mail', emailChat: true });
      // Mail reacts, edits, deletes and confirms reading through Delta Chat headers.
      expect(result.reactions).toBe(true);
      expect(result.edits).toBe(true);
      expect(result.deletes).toBe(true);
      expect(result.readReceipts).toBe(true);
      const plain = threadCapabilitiesOf(manifestOf('mail'), { backend: 'mail', emailChat: false });
      expect(plain.readReceipts).toBe(false);
    });

    await it('gives a plain mail thread no reaction, edit or delete', async () => {
      for (const feature of ['reactions', 'edits', 'deletes'] as const) {
        expect(threadCan(manifestOf('mail'), { backend: 'mail', emailChat: false }, feature)).toBe(false);
      }
    });

    await it('gives replies to a Delta Chat mail thread only', async () => {
      const mail = manifestOf('mail');
      expect(threadCan(mail, { backend: 'mail', emailChat: true }, 'replies')).toBe(true);
      expect(threadCan(mail, { backend: 'mail', emailChat: false }, 'replies')).toBe(false);
    });

    await it('leaves every non-mail backend at its manifest', async () => {
      for (const plugin of BUILTIN_PLUGINS) {
        if (plugin.manifest.name === 'mail') continue;
        const upper = upperBoundOf(plugin.manifest.capabilities);
        for (const emailChat of [false, true]) {
          expect(
            threadCapabilitiesOf(plugin.manifest.capabilities, { backend: plugin.manifest.name, emailChat }),
          ).toStrictEqual(upper);
        }
      }
    });

    await it("keeps today's mail answer: attachments only", async () => {
      const result = threadCapabilitiesOf(manifestOf('mail'), { backend: 'mail', emailChat: false });
      expect(result).toStrictEqual({ ...NO_THREAD_CAPABILITIES, attachments: true });
    });

    await it('lets a narrowing only turn features off', async () => {
      const noFiles: BackendCapabilities = { ...manifestOf('signal'), attachments: false };
      const result = threadCapabilitiesOf(noFiles, { backend: 'signal' }, () => ({
        ...NO_THREAD_CAPABILITIES,
        attachments: true,
        reactions: true,
      }));
      expect(result.attachments).toBe(false);
      expect(result.reactions).toBe(true);
      expect(result.edits).toBe(false);
    });

    await it('pins reaction, edit, delete and read receipt to their own network', async () => {
      expect([...PINNED_FEATURES].sort()).toStrictEqual(['deletes', 'edits', 'reactions', 'readReceipts']);
      for (const feature of PINNED_FEATURES) expect(THREAD_FEATURES.includes(feature)).toBe(true);
    });

    await it('carries mute and pin to the network only where the manifest says so, never for notes', async () => {
      const both: BackendCapabilities = { ...chatty, mutes: true, pins: true };
      expect(chatFlagSupportOf(both, { backend: 'telegram' })).toStrictEqual({ mutes: true, pins: true });
      expect(chatFlagSupportOf(both, { backend: 'telegram', self: true })).toStrictEqual({
        mutes: false,
        pins: true,
      });
      for (const name of ['mail', 'signal', 'xmpp']) {
        expect(chatFlagSupportOf(manifestOf(name), { backend: name })).toStrictEqual({
          mutes: false,
          pins: false,
        });
      }
    });

    await it('lends new-content features across a person, never a feature of an existing message', async () => {
      const signal = { ...NO_THREAD_CAPABILITIES, reactions: true, attachments: true };
      const deltaChat = { ...NO_THREAD_CAPABILITIES, attachments: true, voiceNotes: true, reactions: true };
      const person = personCapabilitiesOf(signal, [signal, deltaChat]);
      expect(person.voiceNotes).toBe(true);
      expect(person.attachments).toBe(true);
      expect(NEW_CONTENT_FEATURES.includes('reactions')).toBe(false);
      const plain = { ...NO_THREAD_CAPABILITIES, attachments: true };
      expect(personCapabilitiesOf(plain, [plain, deltaChat]).reactions).toBe(false);
    });

    await it('offers nothing new when no reachable thread has it', async () => {
      const plain = { ...NO_THREAD_CAPABILITIES, attachments: true };
      expect(personCapabilitiesOf(plain, [plain]).voiceNotes).toBe(false);
      expect(personCapabilitiesOf(NO_THREAD_CAPABILITIES, [])).toStrictEqual(NO_THREAD_CAPABILITIES);
    });
  });
};
