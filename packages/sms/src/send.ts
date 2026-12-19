/**
 * The SMS sender: one plain text to one number, behind a saved `sms.send` grant.
 *
 * The address is a phone number; the permit names it, and both are compared in the form
 * `smsNumber` gives them: `+49 151 5550100`, `+491515550100` and, on a German modem,
 * `0151 5550100` are one grant.
 * A short code is sent as it is. A national number takes the modem's country (SIM, then network),
 * else the locale region's; with none known it is refused rather than guessed, because a text to
 * a wrong country costs money.
 */

import { _, fmt } from '@curlew/protocol';
import type { MessageSender, SendingMessage, SendPermit, SenderFeatures, SentMessage } from '@curlew/protocol';
import { remoteIdOf } from './map.ts';
import { smsNumber } from './number.ts';
import { SMS_MAX_PARTS, smsParts } from './parts.ts';
import type { ModemPort } from './port.ts';
import { memoryReferences, type SentReferences } from './references.ts';

/** Curlew's own cap, not the network's: the modem splits a longer text into parts and each is billed. */
export const SMS_MAX_MESSAGE_CHARS = 1000;

/**
 * The modem did not take the text. Marked `transient`: the one failure class a later try may fix
 * (the modem busy, registering, restarting), as opposed to a refusal, which never will.
 */
export class SmsTransientError extends Error {
  readonly transient = true;
  /**
   * The reason the daemon may log: set only from Curlew's own fixed texts ("No SIM card in the
   * modem"), never from anything a peer or the modem's free text could put there.
   */
  readonly logReason?: string;

  constructor(message: string, options?: { cause?: unknown; logReason?: string }) {
    super(message, options);
    this.name = 'SmsTransientError';
    if (options?.logReason) this.logReason = options.logReason;
  }
}

export class SmsSender implements MessageSender {
  readonly features: SenderFeatures = {
    markdown: false,
    attachments: false,
    replies: false,
    reactions: false,
    edits: false,
    deletes: false,
  };
  private readonly port: ModemPort;
  private readonly permit: SendPermit;
  private readonly now: () => number;
  private readonly references: SentReferences;
  /** The locale region's calling code: the last resort when the modem names no country. */
  private readonly localeDialingCode: string | null;

  constructor(
    port: ModemPort,
    permit: SendPermit,
    now: () => number = Date.now,
    references: SentReferences = memoryReferences(now),
    localeDialingCode: string | null = null,
  ) {
    this.port = port;
    this.permit = permit;
    this.now = now;
    this.references = references;
    this.localeDialingCode = localeDialingCode;
  }

  async send(message: SendingMessage): Promise<SentMessage> {
    const dialingCode = (await this.port.dialingCode?.()) ?? this.localeDialingCode;
    const target = smsNumber(message.to, dialingCode);
    if (target === null) {
      throw new Error(
        fmt(_('{to} is not a number Curlew can send to — use a country code or a short code — nothing was sent'), {
          to: message.to,
        }),
      );
    }
    // The grant names the number as the person saw it, often national (`0151 …`); the target has
    // the modem's country by now. Both take the same country, so the comparison stays exact.
    const granted = this.permit.addresses.some((a) => smsNumber(a, dialingCode) === target);
    if (!granted) {
      throw new Error(
        fmt(_('{to} is not an address the {account} grant names — nothing was sent'), {
          to: message.to,
          account: this.permit.account,
        }),
      );
    }
    if (message.text.trim() === '') throw new Error(_('an SMS needs a text — nothing was sent'));
    if ([...message.text].length > SMS_MAX_MESSAGE_CHARS) {
      throw new Error(
        fmt(_('the text is longer than {max} characters — nothing was sent'), { max: SMS_MAX_MESSAGE_CHARS }),
      );
    }
    const { parts } = smsParts(message.text);
    if (parts > SMS_MAX_PARTS) {
      throw new Error(
        fmt(_('the text would go out as {parts} SMS, more than {max} — nothing was sent'), { parts, max: SMS_MAX_PARTS }),
      );
    }
    let reference: number | null;
    try {
      reference = await this.port.send(target, message.text);
    } catch (error) {
      // A send the modem never answered may have reached the network; another try could send it
      // twice, so the person decides.
      if ((error as { outcomeUnknown?: unknown } | null)?.outcomeUnknown === true) {
        throw new Error(
          fmt(_('the modem did not answer, so the text to {to} may or may not have gone out — not sent again'), {
            to: message.to,
          }),
          { cause: error },
        );
      }
      // Only here is "not sent" known: the modem reported the send failed.
      throw new SmsTransientError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    const at = this.now();
    const id = `out-${remoteIdOf({ number: target, text: message.text } as never, at)}`;
    if (reference !== null) this.references.remember({ number: target, reference, id, chatRemoteId: target, at });
    return {
      target: message.to,
      id,
      sentAt: new Date(at).toISOString(),
      chatRemoteId: target,
      encrypted: false,
    };
  }

  async close(): Promise<void> {
    await this.port.close();
  }
}
