import { describe, expect, it } from '@gjsify/unit';

import type { DaemonPendingAccess } from '../../../src/core/lib/daemon-bus.ts';
import {
  countdownText,
  dialogChoices,
  nextStep,
  secondsLeft,
} from '../../../src/window/access-prompt-model.ts';

const entry = (id: string, over: Partial<DaemonPendingAccess['ask']> = {}): DaemonPendingAccess => ({
  id,
  expiresAt: 125_000,
  ask: { kind: 'write', account: 'xmpp-abc123', contact: 'friend@example.org', oneShot: false, ...over },
});

export default async () => {
  await describe('the access prompt in the window', async () => {
    await it('shows the oldest question, and nothing when there is none', async () => {
      expect(nextStep(null, [entry('q1'), entry('q2')]).show?.id).toBe('q1');
      expect(nextStep(null, [])).toStrictEqual({ close: false, show: null });
    });

    await it('keeps a question on screen while it is open', async () => {
      expect(nextStep('q2', [entry('q1'), entry('q2')])).toStrictEqual({ close: false, show: null });
    });

    await it('closes a settled question and moves on to the next', async () => {
      const step = nextStep('q1', [entry('q2')]);
      expect(step.close).toBe(true);
      expect(step.show?.id).toBe('q2');
      expect(nextStep('q1', [])).toStrictEqual({ close: true, show: null });
    });

    await it('offers the notification buttons, Deny last, without a session answer for a one-shot caller', async () => {
      const ids = (e: DaemonPendingAccess) => dialogChoices(e.ask).map((c) => c.id);
      expect(ids(entry('q'))).toStrictEqual(['once', 'session', 'always', 'deny']);
      expect(ids(entry('q', { oneShot: true }))).toStrictEqual(['once', 'always', 'deny']);
      expect(
        ids(
          entry('q', {
            kind: 'read',
            contact: undefined,
            contacts: ['a@x.org', 'b@x.org'],
            conversation: 'c1',
          }),
        ),
      ).toStrictEqual(['once', 'session', 'always', 'always-group', 'deny']);
    });

    await it('counts down in whole seconds, never below zero', async () => {
      expect(secondsLeft(125_000, 5_000)).toBe(120);
      expect(secondsLeft(125_000, 5_001)).toBe(120);
      expect(secondsLeft(125_000, 200_000)).toBe(0);
      expect(countdownText(125_000, 5_000)).toBe('Answer within 2:00.');
      expect(countdownText(125_000, 65_500)).toBe('Answer within 1:00.');
      expect(countdownText(125_000, 124_000)).toBe('Answer within 0:01.');
    });
  });
};
