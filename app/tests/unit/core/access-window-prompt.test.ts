import { describe, expect, it } from '@gjsify/unit';

import type { PromptChoice, PromptUi } from '../../../src/core/access-broker.ts';
import type { AccessAsk } from '../../../src/core/access.ts';
import { accessCall, createAccessWindowPrompt } from '../../../src/core/access-window-prompt.ts';
import { toPromptAsk } from '../../../src/core/access-prompt.ts';
import {
  DAEMON_INTERFACE_XML,
  DAEMON_WIRE_VERSION,
  DaemonWireMismatchError,
  parseDaemonAccessAck,
  parseDaemonAnswerRequest,
  parseDaemonPendingReply,
  parseDaemonShownRequest,
} from '../../../src/core/lib/daemon-bus.ts';

// Placeholder accounts and addresses only.
const ask = (over: Partial<AccessAsk> = {}): AccessAsk => ({
  account: 'xmpp-abc123',
  contact: 'friend@example.org',
  kind: 'write',
  session: ':1.42/mcp-1',
  oneShot: false,
  preview: 'hello',
  probe: false,
  ...over,
});

/** A notification that stays open until answered, and settles `dismissed` when aborted, like the real one. */
function fakeNotification(auto?: PromptChoice) {
  const shown: AccessAsk[] = [];
  const open: Array<(choice: PromptChoice) => void> = [];
  let aborts = 0;
  const ui: PromptUi = {
    ask: (request, signal) => {
      shown.push(request);
      return new Promise<PromptChoice>((done) => {
        signal.addEventListener(
          'abort',
          () => {
            aborts += 1;
            done('dismissed');
          },
          { once: true },
        );
        if (auto !== undefined) done(auto);
        else open.push(done);
      });
    },
  };
  return { ui, shown, answer: (choice: PromptChoice) => open.shift()?.(choice), aborts: () => aborts };
}

function rig(options: { window?: boolean; notification?: PromptChoice } = {}) {
  const notification = fakeNotification(options.notification);
  const timers: Array<{ callback: () => void; ms: number; live: boolean }> = [];
  const state = { window: options.window === true, pendingSignals: 0 };
  const prompt = createAccessWindowPrompt({
    notification: notification.ui,
    windowPresent: () => state.window,
    emitPending: () => (state.pendingSignals += 1),
    nameOf: () => 'Alex Example',
    timeoutMs: 120_000,
    now: () => 5_000,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as { live: boolean }).live = false;
    },
  });
  const fire = (): void => {
    for (const timer of timers) {
      if (!timer.live) continue;
      timer.live = false;
      timer.callback();
    }
  };
  return { prompt, notification, state, timers, fire };
}

const tick = (): Promise<void> => new Promise((done) => setTimeout(done, 0));
const never = new AbortController().signal;

export default async () => {
  await describe('the window-and-notification prompt', async () => {
    await it('asks with a notification only when no window runs', async () => {
      const { prompt, notification, state } = rig({ window: false });
      const reply = prompt.ask(ask(), never);
      expect(notification.shown.length).toBe(1);
      expect(prompt.pending().length).toBe(1);
      expect(state.pendingSignals).toBe(1);
      notification.answer('once');
      expect(await reply).toBe('once');
      expect(prompt.pending().length).toBe(0);
    });

    await it('lists the question with its text fields, the daemon-resolved name and the expiry', async () => {
      const { prompt } = rig({ window: false });
      void prompt.ask(ask({ attachments: ['a.pdf'] }), never);
      const [entry] = prompt.pending();
      expect(entry.name).toBe('Alex Example');
      expect(entry.expiresAt).toBe(125_000);
      expect(entry.ask.preview).toBe('hello');
      expect(entry.ask.attachments?.[0]).toBe('a.pdf');
      expect(JSON.stringify(entry).includes(':1.42')).toBe(false);
      expect('session' in entry.ask).toBe(false);
      expect('probe' in entry.ask).toBe(false);
    });

    await it('keeps the notification away while a window says it shows the question', async () => {
      const { prompt, notification, fire } = rig({ window: true });
      const reply = prompt.ask(ask(), never);
      const [entry] = prompt.pending();
      expect(notification.shown.length).toBe(0);
      expect(prompt.shown(entry.id)).toBe(true);
      fire();
      expect(notification.shown.length).toBe(0);
      expect(prompt.answer(entry.id, 'always')).toBe(true);
      expect(await reply).toBe('always');
      expect(prompt.answer(entry.id, 'once')).toBe(false);
    });

    await it('shows the notification when the window never says it shows the question', async () => {
      const { prompt, notification, fire, timers } = rig({ window: true });
      const reply = prompt.ask(ask(), never);
      expect(timers[0].ms).toBe(1_500);
      expect(notification.shown.length).toBe(0);
      fire();
      expect(notification.shown.length).toBe(1);
      notification.answer('deny');
      expect(await reply).toBe('deny');
    });

    await it('takes the notification down when the window answers first', async () => {
      const { prompt, notification, fire, state } = rig({ window: true });
      const reply = prompt.ask(ask(), never);
      fire();
      const signals = state.pendingSignals;
      prompt.answer(prompt.pending()[0].id, 'session');
      expect(await reply).toBe('session');
      expect(notification.aborts()).toBe(1);
      expect(state.pendingSignals).toBe(signals + 1);
    });

    await it('tells the window the question is gone when the notification answers first', async () => {
      const { prompt, notification, fire, state } = rig({ window: true });
      const reply = prompt.ask(ask(), never);
      const id = prompt.pending()[0].id;
      fire();
      const signals = state.pendingSignals;
      notification.answer('once');
      expect(await reply).toBe('once');
      expect(prompt.pending().length).toBe(0);
      expect(state.pendingSignals).toBe(signals + 1);
      expect(prompt.answer(id, 'deny')).toBe(false);
      expect(prompt.shown(id)).toBe(false);
    });

    await it('cleans both up when the broker gives up', async () => {
      const { prompt, notification, fire, state } = rig({ window: true });
      const controller = new AbortController();
      const reply = prompt.ask(ask(), controller.signal);
      fire();
      controller.abort();
      expect(await reply).toBe('dismissed');
      expect(notification.aborts()).toBe(1);
      expect(prompt.pending().length).toBe(0);
      expect(state.pendingSignals).toBe(2);
    });

    await it('stops the ack wait when the broker gives up first', async () => {
      const { prompt, notification, fire } = rig({ window: true });
      const controller = new AbortController();
      const reply = prompt.ask(ask(), controller.signal);
      controller.abort();
      await reply;
      fire();
      expect(notification.shown.length).toBe(0);
    });

    await it('falls back to the notification when the window that showed the question leaves', async () => {
      const { prompt, notification, state } = rig({ window: true });
      void prompt.ask(ask(), never);
      prompt.shown(prompt.pending()[0].id);
      state.window = false;
      prompt.windowLeft();
      expect(notification.shown.length).toBe(1);
    });

    await it('waits for the window when there is no notification service but a window', async () => {
      const { prompt, fire, state } = rig({ window: true, notification: 'unavailable' });
      let settled: PromptChoice | null = null;
      const reply = prompt.ask(ask(), never).then((c) => (settled = c));
      fire();
      await tick();
      expect(settled).toBe(null);
      prompt.answer(prompt.pending()[0].id, 'once');
      await reply;
      expect(settled).toBe('once');
      expect(state.window).toBe(true);
    });

    await it('is unavailable when neither a window nor a notification service exists', async () => {
      const { prompt } = rig({ window: false, notification: 'unavailable' });
      expect(await prompt.ask(ask(), never)).toBe('unavailable');
    });

    await it('treats a dismissed notification as a refusal', async () => {
      const { prompt, notification } = rig({ window: false });
      const reply = prompt.ask(ask(), never);
      notification.answer('dismissed');
      expect(await reply).toBe('dismissed');
    });

    await it('lists several questions oldest first', async () => {
      const { prompt } = rig({ window: false });
      void prompt.ask(ask({ contact: 'a@example.org' }), never);
      void prompt.ask(ask({ contact: 'b@example.org' }), never);
      expect(prompt.pending().map((e) => e.ask.contact)).toStrictEqual(['a@example.org', 'b@example.org']);
    });
  });

  await describe('the bus calls about the window question', async () => {
    const answerJson = (id: string, choice: string) => JSON.stringify({ v: DAEMON_WIRE_VERSION, id, choice });

    await it('lets the window answer and refuses every other sender', async () => {
      const { prompt } = rig({ window: true });
      const reply = prompt.ask(ask(), never);
      const id = prompt.pending()[0].id;
      const stranger = accessCall('AnswerAccess', answerJson(id, 'once'), ':1.99', ':1.5', prompt);
      expect(stranger.kind).toBe('denied');
      expect(prompt.pending().length).toBe(1);
      expect(accessCall('AnswerAccess', answerJson(id, 'once'), ':1.5', null, prompt).kind).toBe('denied');
      expect(
        accessCall('AccessShown', JSON.stringify({ v: DAEMON_WIRE_VERSION, id }), ':1.99', ':1.5', prompt)
          .kind,
      ).toBe('denied');
      const ok = accessCall('AnswerAccess', answerJson(id, 'once'), ':1.5', ':1.5', prompt);
      expect(ok.kind === 'reply' && ok.json === `{"v":${DAEMON_WIRE_VERSION},"ok":true}`).toBe(true);
      expect(await reply).toBe('once');
    });

    await it('refuses a choice the person cannot give and a foreign version', async () => {
      const { prompt } = rig({ window: true });
      void prompt.ask(ask(), never);
      const id = prompt.pending()[0].id;
      expect(accessCall('AnswerAccess', answerJson(id, 'timeout'), ':1.5', ':1.5', prompt).kind).toBe(
        'invalid',
      );
      expect(
        accessCall('AnswerAccess', JSON.stringify({ v: 1, id, choice: 'once' }), ':1.5', ':1.5', prompt).kind,
      ).toBe('invalid');
      expect(prompt.pending().length).toBe(1);
    });

    await it('answers the list to any caller, without session or probe', async () => {
      const { prompt } = rig({ window: false });
      void prompt.ask(ask(), never);
      const out = accessCall('PendingAccess', '', ':1.99', null, prompt);
      expect(out.kind).toBe('reply');
      const json = out.kind === 'reply' ? out.json : '';
      expect(parseDaemonPendingReply(json).pending.length).toBe(1);
      expect(json.includes('mcp-1')).toBe(false);
    });

    await it('declares the three methods and the signal at wire 12', async () => {
      expect(DAEMON_WIRE_VERSION).toBe(12);
      for (const name of ['PendingAccess', 'AnswerAccess', 'AccessShown'])
        expect(DAEMON_INTERFACE_XML.includes(`<method name="${name}">`)).toBe(true);
      expect(DAEMON_INTERFACE_XML.includes('<signal name="AccessPending"/>')).toBe(true);
    });
  });

  await describe('the access-window parsers', async () => {
    await it('reads an answer and a shown notice', async () => {
      const v = DAEMON_WIRE_VERSION;
      expect(parseDaemonAnswerRequest(JSON.stringify({ v, id: 'q1', choice: 'always-group' })).choice).toBe(
        'always-group',
      );
      expect(parseDaemonShownRequest(JSON.stringify({ v, id: 'q1' })).id).toBe('q1');
      expect(parseDaemonAccessAck(JSON.stringify({ v, ok: false })).ok).toBe(false);
    });

    await it('refuses malformed input', async () => {
      const v = DAEMON_WIRE_VERSION;
      for (const bad of [
        'nope',
        '[]',
        JSON.stringify({ v, id: '', choice: 'once' }),
        JSON.stringify({ v, id: 'q', choice: 'dismissed' }),
      ]) {
        let threw = false;
        try {
          parseDaemonAnswerRequest(bad);
        } catch {
          threw = true;
        }
        expect(threw).toBe(true);
      }
      let mismatch: unknown;
      try {
        parseDaemonShownRequest(JSON.stringify({ v: v - 1, id: 'q' }));
      } catch (error) {
        mismatch = error;
      }
      expect(mismatch instanceof DaemonWireMismatchError).toBe(true);
    });

    await it('refuses a pending list with a malformed question', async () => {
      const v = DAEMON_WIRE_VERSION;
      let threw = false;
      try {
        parseDaemonPendingReply(
          JSON.stringify({ v, pending: [{ id: 'q1', expiresAt: 1, ask: { kind: 'poke', account: 'a' } }] }),
        );
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      expect(parseDaemonPendingReply(JSON.stringify({ v, pending: [] })).pending.length).toBe(0);
    });

    await it('copies only the text fields of a request', async () => {
      const copy = toPromptAsk(ask({ contacts: undefined }));
      expect(Object.keys(copy).sort().join(',')).toBe('account,contact,kind,oneShot,preview');
    });
  });
};
