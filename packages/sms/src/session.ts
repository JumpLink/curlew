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
import { classify, incomingEvents } from './map.ts';
import type { ModemPort, ModemSms } from './port.ts';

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
  private wake: (() => void) | null = null;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeGone: () => void;
  /** The modem went away under the session; the engine reconnects, which finds it again. */
  private gone = false;

  constructor(port: ModemPort, mode: DeliveryMode, now: () => number = Date.now) {
    this.port = port;
    this.mode = mode;
    this.now = now;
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
          events.push(...incomingEvents(sms, this.now()));
          this.pending.push(sms.path);
          break;
        case 'status-report':
          this.pending.push(sms.path);
          break;
        default:
          break;
      }
    }
    return events.length > 0 ? events : null;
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
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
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
