import { Readable } from 'node:stream';

import { describe, expect, it } from '@gjsify/unit';

import { rebuildConversations, SCHEMA_VERSION } from '@curlew/store';
import { createRebuilds, type FullRebuild } from '../../../src/core/actions/index-sync.ts';
import {
  rebuildInChild,
  rebuildIndex,
  RebuildStoppedError,
  runRebuildChild,
} from '../../../src/core/actions/rebuild-child.ts';
import { freshDb } from '../store/fixtures.ts';

/** The full rebuild in a process of its own (#639). The children here are one-liners of `sh`. */

const RESULT: FullRebuild = { conversations: 3, messages: 5, participants: 2, contacts: null };
const sh = (script: string): string[] => ['sh', '-c', script];
const prints = (delay = ''): string[] => sh(`${delay} echo 'a stray line'; echo '${JSON.stringify(RESULT)}'`);

const failure = async (run: Promise<unknown>): Promise<unknown> => {
  try {
    await run;
  } catch (err) {
    return err;
  }
  return null;
};

export default async () => {
  await describe('core/rebuild-child', async () => {
    await it('returns what the child printed, and the caller keeps running meanwhile', async () => {
      let ticks = 0;
      const timer = setInterval(() => ticks++, 20);
      expect(await runRebuildChild(prints('sleep 0.4;'), null)).toStrictEqual(RESULT);
      clearInterval(timer);
      expect(ticks >= 5).toBe(true);
    });

    await it('hands the address book to the child', async () => {
      const contacts = [{ uid: 'c1', name: 'Änne', org: null, emails: [], phones: [] }];
      const echo = sh(
        `read -r line; [ "$line" = '${JSON.stringify(contacts)}' ] && echo '${JSON.stringify(RESULT)}'`,
      );
      // `read` wants the line ended, which JSON is not: it still fills the variable.
      expect(await runRebuildChild(echo, contacts)).toStrictEqual(RESULT);
    });

    await it('rebuilds here when the child fails, cannot start, prints nothing, or does not exist', async () => {
      for (const command of [sh('exit 3'), ['/nonexistent/curlew'], sh('true'), null]) {
        const db = freshDb();
        try {
          expect((await rebuildInChild(db, null, command)).conversations).toBe(0);
        } finally {
          db.close();
        }
      }
    });

    await it('does not start over when the child was stopped from outside', async () => {
      const db = freshDb();
      try {
        expect(
          (await failure(rebuildInChild(db, null, sh('kill -TERM $$')))) instanceof RebuildStoppedError,
        ).toBe(true);
      } finally {
        db.close();
      }
    });

    await it('refuses a caller with another index version before it opens the index', async () => {
      let opened = 0;
      const open = () => {
        opened++;
        return freshDb();
      };
      expect(await failure(rebuildIndex(SCHEMA_VERSION - 1, open))).not.toBe(null);
      expect(opened).toBe(0);
      expect((await rebuildIndex(SCHEMA_VERSION, open, Readable.from(['nu', 'll']))).conversations).toBe(0);
    });

    await it('never runs two rebuilds at once, also after one that failed', async () => {
      const db = freshDb();
      let running = 0;
      let most = 0;
      let runs = 0;
      const { afterChats, afterSync } = createRebuilds(
        async (index) => {
          running++;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, 10));
          running--;
          if (++runs === 1) throw new Error('first one fails');
          return { ...rebuildConversations(index), contacts: null };
        },
        async () => null,
      );
      try {
        const [first, second] = await Promise.all([failure(afterChats(db)), afterSync(db), afterChats(db)]);
        expect((first as Error).message).toBe('first one fails');
        expect(second.conversations).toBe(0);
        expect(most).toBe(1);
        expect(runs).toBe(2);
      } finally {
        db.close();
      }
    });
  });
};
