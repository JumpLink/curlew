import { describe, expect, it } from '@gjsify/unit';

import {
  knownWaVersion,
  REFRESH_MS,
  resetWaVersionForTests,
  resolveWaVersion,
  type WaVersion,
} from '@curlew/whatsapp';

// No network: the two sources are fakes and the clock is ours.
const WEB: WaVersion = [2, 3000, 1000000002];
const BAILEYS: WaVersion = [2, 3000, 1000000001];

function sources(calls: string[], web: 'ok' | 'stale' | 'throws', baileys: 'ok' | 'stale') {
  return {
    web: async () => {
      calls.push('web');
      if (web === 'throws') throw new Error('offline');
      return { version: WEB, isLatest: web === 'ok' };
    },
    baileys: async () => {
      calls.push('baileys');
      return { version: BAILEYS, isLatest: baileys === 'ok' };
    },
  };
}

export default async () => {
  await describe('WhatsApp client version', async () => {
    await it('takes the version WhatsApp Web announces', async () => {
      const calls: string[] = [];
      resetWaVersionForTests({ sources: sources(calls, 'ok', 'ok') });
      expect(await resolveWaVersion()).toStrictEqual(WEB);
      expect(calls).toStrictEqual(['web']);
      expect(knownWaVersion()).toStrictEqual(WEB);
    });

    await it("falls back to the Baileys project's number when the web source fails", async () => {
      const calls: string[] = [];
      resetWaVersionForTests({ sources: sources(calls, 'throws', 'ok') });
      expect(await resolveWaVersion()).toStrictEqual(BAILEYS);
      expect(calls).toStrictEqual(['web', 'baileys']);
    });

    await it('leaves the choice to Baileys when nothing fresh could be fetched', async () => {
      const calls: string[] = [];
      resetWaVersionForTests({ sources: sources(calls, 'stale', 'stale') });
      expect(await resolveWaVersion()).toBe(undefined);
      expect(knownWaVersion()).toBe(undefined);
    });

    await it('asks once while the answer is fresh and again after the refresh interval', async () => {
      const calls: string[] = [];
      let now = 1_000;
      resetWaVersionForTests({ sources: sources(calls, 'ok', 'ok'), now: () => now });
      await resolveWaVersion();
      await resolveWaVersion();
      expect(calls.length).toBe(1);
      now += REFRESH_MS + 1;
      await resolveWaVersion();
      expect(calls.length).toBe(2);
    });

    await it('shares one lookup between callers that arrive together', async () => {
      const calls: string[] = [];
      resetWaVersionForTests({ sources: sources(calls, 'ok', 'ok') });
      await Promise.all([resolveWaVersion(), resolveWaVersion(), resolveWaVersion()]);
      expect(calls.length).toBe(1);
    });

    await it('keeps the last good version when a refresh fails', async () => {
      let now = 1_000;
      let failing = false;
      resetWaVersionForTests({
        sources: {
          web: async () => {
            if (failing) throw new Error('offline');
            return { version: WEB, isLatest: true };
          },
          baileys: async () => ({ version: BAILEYS, isLatest: false }),
        },
        now: () => now,
      });
      await resolveWaVersion();
      failing = true;
      now += REFRESH_MS + 1;
      expect(await resolveWaVersion()).toStrictEqual(WEB);
    });

    resetWaVersionForTests();
  });
};
