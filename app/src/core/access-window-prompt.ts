/**
 * The prompt that asks in the window AND in a notification (ADR 0009, addendum).
 *
 * A question is registered here, in daemon memory, and announced to the window (`AccessPending`).
 * A window that is running and focused shows it and says so (`AccessShown`); then the notification
 * is not needed. A window that is absent, in the background or silent for `ackWaitMs` leaves the
 * notification to do the asking. The first answer wins: the window's `answer` or the
 * notification's button. The loser is cancelled — the notification is taken down through its abort
 * signal, the window is told through `AccessPending` that the question is gone.
 *
 * Pure: the notification prompt, the window probe, the signal and the timers are injected, so the
 * race is tested without a bus. The Gio side is `lib/daemon-send-service.ts`.
 */

import type { PromptChoice, PromptUi } from './access-broker.ts';
import { ACCESS_PROMPT_TIMEOUT_MS, type AccessAsk } from './access.ts';
import { toPromptAsk, type AnswerChoice } from './access-prompt.ts';
import {
  DAEMON_WIRE_VERSION,
  type DaemonAccessAck,
  type DaemonPendingAccess,
  type DaemonPendingReply,
  parseDaemonAnswerRequest,
  parseDaemonShownRequest,
} from './lib/daemon-bus.ts';

/** How long a running window gets to say it shows the question before the notification does. */
export const ACCESS_WINDOW_ACK_MS = 1_500;

export interface AccessWindowPromptOptions {
  /** The notification, shown in the background or when no window answers in time. */
  notification: PromptUi;
  /** Is a window running right now (does it own the application's bus name)? */
  windowPresent: () => boolean;
  /** `AccessPending`: ask `PendingAccess` again. */
  emitPending: () => void;
  /** The contact's name from the daemon's own index, for the window's text. */
  nameOf?: (ask: AccessAsk) => string | undefined;
  /** The broker's timeout; the window counts down to it. */
  timeoutMs?: number;
  ackWaitMs?: number;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** The prompt, plus what the bus methods call. */
export interface AccessWindowPrompt extends PromptUi {
  /** The open questions, oldest first. */
  pending(): DaemonPendingAccess[];
  /** The window answers `id`. False when it is no longer open. */
  answer(id: string, choice: AnswerChoice): boolean;
  /** The window shows `id` in a focused window. False when it is no longer open. */
  shown(id: string): boolean;
  /** The window left the bus: every question only it showed goes to a notification. */
  windowLeft(): void;
}

interface Entry {
  view: DaemonPendingAccess;
  ask: AccessAsk;
  settle(choice: PromptChoice): void;
  windowShows(): void;
  /** The window that showed the question is gone: the notification takes over. */
  notify(): void;
}

export function createAccessWindowPrompt(options: AccessWindowPromptOptions): AccessWindowPrompt {
  const open = new Map<string, Entry>();
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? ((callback, ms) => setTimeout(callback, ms));
  const clearTimer =
    options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let counter = 0;

  const ask = (request: AccessAsk, signal: AbortSignal): Promise<PromptChoice> =>
    new Promise<PromptChoice>((resolve) => {
      if (signal.aborted) {
        resolve('dismissed');
        return;
      }
      const id = `q${++counter}`;
      let name: string | undefined;
      try {
        name = options.nameOf?.(request);
      } catch {
        // A name is convenience: the window shows the address without it.
      }
      const view: DaemonPendingAccess = {
        id,
        ask: toPromptAsk(request),
        ...(name === undefined ? {} : { name }),
        expiresAt: now() + (options.timeoutMs ?? ACCESS_PROMPT_TIMEOUT_MS),
      };
      const notice = new AbortController();
      let settled = false;
      let ackTimer: unknown;
      let notified = false;

      const settle = (choice: PromptChoice): void => {
        if (settled) return;
        settled = true;
        if (ackTimer !== undefined) clearTimer(ackTimer);
        signal.removeEventListener('abort', onAbort);
        notice.abort();
        open.delete(id);
        options.emitPending();
        resolve(choice);
      };
      const onAbort = (): void => settle('dismissed');
      signal.addEventListener('abort', onAbort, { once: true });

      const notify = (): void => {
        if (settled || notified) return;
        notified = true;
        options.notification.ask(request, notice.signal).then(
          (choice) => {
            // No notification service, but a window that can still ask: not a refusal yet.
            if (choice === 'unavailable' && options.windowPresent()) return;
            settle(choice);
          },
          () => {
            if (!options.windowPresent()) settle('unavailable');
          },
        );
      };

      open.set(id, {
        view,
        ask: request,
        settle,
        windowShows: () => {
          if (ackTimer !== undefined) {
            clearTimer(ackTimer);
            ackTimer = undefined;
          }
          // The window asks already; the notification comes back only if the window leaves.
        },
        notify,
      });
      options.emitPending();
      if (options.windowPresent()) {
        ackTimer = setTimer(() => {
          ackTimer = undefined;
          notify();
        }, options.ackWaitMs ?? ACCESS_WINDOW_ACK_MS);
      } else {
        notify();
      }
    });

  return {
    ask,
    pending: () => [...open.values()].map((entry) => entry.view),
    answer: (id, choice) => {
      const entry = open.get(id);
      if (!entry) return false;
      entry.settle(choice);
      return true;
    },
    windowLeft: () => {
      for (const entry of open.values()) entry.notify();
    },
    shown: (id) => {
      const entry = open.get(id);
      if (!entry) return false;
      entry.windowShows();
      return true;
    },
  };
}

/** What a bus call about the window's question comes to; the transport turns it into a reply or an error. */
export type AccessCallOutcome =
  | { kind: 'reply'; json: string }
  | { kind: 'denied' }
  | { kind: 'invalid'; message: string };

/**
 * `PendingAccess`, `AnswerAccess` and `AccessShown`. The last two settle a question the person is
 * asked, so only the window may make them: `sender` must be the bus connection that owns the
 * application's name (`windowOwner`, null while no window runs). Everyone else is `denied`.
 */
export function accessCall(
  method: string,
  json: string,
  sender: string,
  windowOwner: string | null,
  prompt: AccessWindowPrompt,
): AccessCallOutcome {
  if (method === 'PendingAccess') {
    const reply: DaemonPendingReply = { v: DAEMON_WIRE_VERSION, pending: prompt.pending() };
    return { kind: 'reply', json: JSON.stringify(reply) };
  }
  if (windowOwner === null || sender !== windowOwner) return { kind: 'denied' };
  try {
    const ok =
      method === 'AnswerAccess'
        ? (() => {
            const request = parseDaemonAnswerRequest(json);
            return prompt.answer(request.id, request.choice);
          })()
        : prompt.shown(parseDaemonShownRequest(json).id);
    const ack: DaemonAccessAck = { v: DAEMON_WIRE_VERSION, ok };
    return { kind: 'reply', json: JSON.stringify(ack) };
  } catch (error) {
    return { kind: 'invalid', message: error instanceof Error ? error.message : String(error) };
  }
}
