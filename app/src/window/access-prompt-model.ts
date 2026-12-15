/**
 * The window's side of an agent's access question (ADR 0009, addendum), as pure functions: which
 * question is on screen, which answers the dialog offers and how the countdown reads. No GTK, no
 * bus — both runtimes test it.
 */

import { _, fmt } from '@curlew/protocol';
import { portalButtons, type AnswerChoice } from '../core/access-prompt.ts';
import type { DaemonPendingAccess } from '../core/lib/daemon-bus.ts';

/** What to do with the dialog after the daemon's list of open questions changed. */
export interface PromptStep {
  /** The dialog on screen belongs to a question that is gone (answered elsewhere, or timed out). */
  close: boolean;
  /** The question to show next (the oldest), or null. Never the one already on screen. */
  show: DaemonPendingAccess | null;
}

/** One question at a time, the oldest first; a question on screen stays until it is settled. */
export function nextStep(shownId: string | null, pending: readonly DaemonPendingAccess[]): PromptStep {
  const stillOpen = shownId !== null && pending.some((entry) => entry.id === shownId);
  if (stillOpen) return { close: false, show: null };
  const next = pending.find((entry) => entry.id !== shownId) ?? null;
  return { close: shownId !== null, show: next };
}

/** The answers of the dialog, in the order of the notification's buttons. Deny is the safe one. */
export function dialogChoices(ask: DaemonPendingAccess['ask']): Array<{ id: AnswerChoice; label: string }> {
  return portalButtons(ask).map((button) => ({ id: button.action as AnswerChoice, label: button.label }));
}

/** Whole seconds left, never below zero. */
export function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000));
}

/** "Answer within 1:59." */
export function countdownText(expiresAt: number, now: number): string {
  const total = secondsLeft(expiresAt, now);
  const time = `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  return fmt(_('Answer within {time}.'), { time });
}
