/**
 * The agent's access question as a dialog in the window (ADR 0009, addendum).
 *
 * The daemon owns the question; this only shows it. It asks the daemon for the open questions at
 * start and whenever the daemon says they changed, shows the oldest one as an `Adw.AlertDialog`
 * and sends the person's answer back. A window that is not focused creates nothing visible and
 * says nothing: the daemon's notification asks instead, and the dialog appears when focus arrives
 * (it never takes focus itself). Showing it in a focused window is reported back (`shown`), which
 * is what makes the daemon skip the notification.
 */

import Adw from 'gi://Adw?version=1';
import GLib from 'gi://GLib?version=2.0';

import { promptText, type AnswerChoice } from '../core/access-prompt.ts';
import type { DaemonPendingAccess } from '../core/lib/daemon-bus.ts';
import { countdownText, dialogChoices, nextStep } from './access-prompt-model.ts';

/** Where the questions come from: the daemon over the bus, or a fake in a test. */
export interface AccessQuestionSource {
  pending(): Promise<DaemonPendingAccess[]>;
  answer(id: string, choice: AnswerChoice): Promise<void>;
  /** The question is on screen in a focused window. */
  shown(id: string): void;
  /** Call `onChange` when the open questions may have changed; returns the way to stop. */
  subscribe(onChange: () => void): () => void;
}

export interface AccessPromptView {
  /** Raise the window; the dialog follows as the window becomes active. */
  show(): void;
  dispose(): void;
}

export function installAccessPrompt(
  window: Adw.ApplicationWindow,
  source: AccessQuestionSource,
  now: () => number = Date.now,
): AccessPromptView {
  let current: { entry: DaemonPendingAccess; dialog: Adw.AlertDialog | null; tick: number } | null = null;
  let acked = new Set<string>();
  // Answered here, but the daemon's list may still carry them until its next signal.
  let answered = new Set<string>();

  const stopTick = (): void => {
    if (current && current.tick !== 0) GLib.source_remove(current.tick);
    if (current) current.tick = 0;
  };

  const close = (): void => {
    if (!current) return;
    stopTick();
    const { dialog } = current;
    current = null;
    // `force_close` fires no response: the question is already settled.
    dialog?.force_close();
  };

  const present = (): void => {
    if (!current || current.dialog || !window.is_active) return;
    const { entry } = current;
    const { summary, body } = promptText(entry.ask, entry.name);
    const dialog = new Adw.AlertDialog({
      heading: summary,
      body: `${body}\n\n${countdownText(entry.expiresAt, now())}`,
    });
    const choices = dialogChoices(entry.ask);
    for (const choice of choices) dialog.add_response(choice.id, choice.label);
    dialog.set_default_response('deny');
    dialog.set_close_response('deny');
    dialog.connect('response', (_d, id: string) => {
      if (current?.dialog !== dialog) return;
      stopTick();
      current = null;
      answered.add(entry.id);
      void source.answer(entry.id, id as AnswerChoice).catch(() => {});
    });
    current.dialog = dialog;
    current.tick = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
      dialog.set_body(`${body}\n\n${countdownText(entry.expiresAt, now())}`);
      return GLib.SOURCE_CONTINUE;
    });
    dialog.present(window);
    if (!acked.has(entry.id)) {
      acked.add(entry.id);
      source.shown(entry.id);
    }
  };

  const sync = (all: DaemonPendingAccess[]): void => {
    const pending = all.filter((entry) => !answered.has(entry.id));
    const listed = new Set(all.map((entry) => entry.id));
    acked = new Set([...acked].filter((id) => listed.has(id)));
    answered = new Set([...answered].filter((id) => listed.has(id)));
    const step = nextStep(current?.entry.id ?? null, pending);
    if (step.close) close();
    if (step.show) {
      current = { entry: step.show, dialog: null, tick: 0 };
      present();
    }
  };

  const refresh = (): void => {
    source.pending().then(sync, () => {});
  };

  const active = window.connect('notify::is-active', () => present());
  const stop = source.subscribe(refresh);
  refresh();

  return {
    show: () => {
      window.present();
      // Asked again: the daemon may know of a question the signal did not reach this window yet.
      refresh();
    },
    dispose: () => {
      stop();
      window.disconnect(active);
      close();
    },
  };
}
