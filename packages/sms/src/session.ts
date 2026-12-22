/**
 * The delivery session over a modem: what the modem holds, then — in `follow` mode — what arrives.
 *
 * The modem is not an archive we keep: a text is deleted from it once the index has it (the same
 * contract as every delivery network, `DeliverySession.nextBatch`). So deletion happens at the NEXT
 * `nextBatch` call, which is the engine's acknowledgement. A session closed without that call leaves
 * the texts on the modem, and the next run hands them over again under the same remote id.
 */

import { _, errText } from '@curlew/protocol';
import type { DeliveryEvent, DeliveryMode, DeliveryOutcome, DeliverySession } from '@curlew/protocol';
import { classify, incomingEvents, incompleteEvents, partialDeadline } from './map.ts';
import { deliveryOutcome } from './port.ts';
import type { ModemPort, ModemSms } from './port.ts';
import { memoryReferences, type SentReferences } from './references.ts';

/** The longest sleep while a text waits for its parts; timers stand still while a phone sleeps. */
const PARTIAL_CHECK_MS = 60 * 60 * 1000;

export class SmsSession implements DeliverySession {
  private readonly port: ModemPort;
  private readonly mode: DeliveryMode;
  private readonly now: () => number;
  private listed = false;
  private closed = false;
  private caughtUp = false;
  private error: string | null = null;
  private readonly queue: ModemSms[] = [];
  /** Handed over (or consumed) and not yet acknowledged. */
  private pending: string[] = [];
  /** Texts still missing parts, by path: when each counts as never coming complete. */
  private readonly partials = new Map<string, number>();
  private wake: (() => void) | null = null;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeGone: () => void;
  /** The modem went away under the session; the engine reconnects, which finds it again. */
  private gone = false;

  private readonly references: SentReferences;

  constructor(
    port: ModemPort,
    mode: DeliveryMode,
    now: () => number = Date.now,
    references: SentReferences = memoryReferences(now),
  ) {
    this.port = port;
    this.mode = mode;
    this.now = now;
    this.references = references;
    // Subscribed before the first list, so a text arriving in between is not missed; a text seen
    // twice has the same remote id and lands on one stored message.
    this.unsubscribe = port.onAdded((sms) => {
      this.queue.push(sms);
      this.wake?.();
    });
    this.unsubscribeGone =
      port.onGone?.(() => {
        this.gone = true;
        this.error = _('the modem went away — waiting for it to come back');
        this.wake?.();
      }) ?? (() => {});
  }

  private take(all: ModemSms[]): DeliveryEvent[] | null {
    const events: DeliveryEvent[] = [];
    for (const sms of all) {
      switch (classify(sms)) {
        case 'incoming':
          this.partials.delete(sms.path);
          events.push(...incomingEvents(sms, this.now()));
          this.pending.push(sms.path);
          break;
        case 'status-report': {
          const event = this.report(sms);
          if (event) events.push(event);
          this.pending.push(sms.path);
          break;
        }
        case 'partial':
          if (!this.partials.has(sms.path)) this.partials.set(sms.path, partialDeadline(sms, this.now()));
          break;
        default:
          break;
      }
    }
    return events.length > 0 ? events : null;
  }

  /**
   * The texts whose missing parts are overdue, as notes in their place, to be deleted like any
   * other: left on the modem they fill its store until no new text gets in. The modem is asked
   * again first, since one may have completed or gone meanwhile.
   */
  private async takeOverdue(): Promise<DeliveryEvent[] | null> {
    const overdue = new Set([...this.partials].filter(([, due]) => due <= this.now()).map(([path]) => path));
    if (overdue.size === 0) return null;
    const events: DeliveryEvent[] = [];
    for (const sms of await this.port.list()) {
      if (!overdue.has(sms.path) || classify(sms) !== 'partial') continue;
      events.push(...incompleteEvents(sms, this.now()));
      this.pending.push(sms.path);
    }
    for (const path of overdue) this.partials.delete(path);
    return events.length > 0 ? events : null;
  }

  /** Until something arrives, the session ends, or a text in parts may be overdue. */
  private async sleep(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
      if (this.partials.size === 0) return;
      const wait = Math.min(...this.partials.values()) - this.now();
      timer = setTimeout(resolve, Math.min(PARTIAL_CHECK_MS, Math.max(0, wait)));
    });
    this.wake = null;
    clearTimeout(timer);
  }

  /**
   * A status report on one of our sends, as the event that marks it delivered or failed. Null for
   * a report on a send this device does not know, or one that says the network is still trying:
   * deleted all the same, because a later report on the same text brings the final word.
   */
  private report(sms: ModemSms): DeliveryEvent | null {
    if (sms.messageReference === undefined || sms.deliveryState === undefined) return null;
    const outcome = deliveryOutcome(sms.deliveryState);
    if (outcome === 'pending') return null;
    const sent = this.references.find(sms.number, sms.messageReference);
    if (sent === null) return null;
    this.references.forget(sent);
    return {
      type: 'peer-delivery',
      chatRemoteId: sent.chatRemoteId,
      remoteIds: [sent.id],
      delivered: outcome === 'delivered',
    };
  }

  private async acknowledge(): Promise<void> {
    const paths = this.pending;
    this.pending = [];
    for (const path of paths) {
      try {
        await this.port.remove(path);
      } catch (err) {
        // Not fatal: the text stays on the modem and comes again under the same id.
        this.error = errText(err);
      }
    }
  }

  async nextBatch(): Promise<DeliveryEvent[] | null> {
    // Nothing to delete on a modem that is gone: what was handed over stays on it and comes again
    // under the same remote id once it is back.
    if (this.gone) return null;
    await this.acknowledge();
    if (!this.listed) {
      this.listed = true;
      try {
        const batch = this.take(await this.port.list());
        if (batch) return batch;
      } catch (err) {
        this.error = errText(err);
        return null;
      }
      await this.acknowledge();
    }
    if (this.mode === 'catch-up') {
      this.caughtUp = this.error === null;
      return null;
    }
    this.caughtUp = true;
    while (!this.closed && !this.gone) {
      if (this.queue.length > 0) {
        const batch = this.take(this.queue.splice(0));
        if (batch) return batch;
        await this.acknowledge();
        continue;
      }
      try {
        const overdue = await this.takeOverdue();
        if (overdue) return overdue;
      } catch (err) {
        this.error = errText(err);
        return null;
      }
      // Something may have come while the modem was asked.
      if (this.queue.length === 0 && !this.closed && !this.gone) await this.sleep();
    }
    return null;
  }

  outcome(): DeliveryOutcome {
    return { caughtUp: this.caughtUp, error: this.error };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribe();
    this.unsubscribeGone();
    this.wake?.();
    await this.port.close();
  }
}
