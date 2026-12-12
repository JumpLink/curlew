/**
 * The SMS sender: one plain text to one number, behind a saved `sms.send` grant.
 *
 * The address is a phone number; the permit names it, and it is compared in the canonical form
 * (`normalizeAddress('phone', …)`), so `+49 000 0000000` and `+490000000000` are one grant.
 * A short code is sent as it is. A national number takes the modem's country; with none known it
 * is refused rather than guessed, because a text to a wrong country costs money.
 */

import { _, fmt, normalizeAddress } from '@curlew/protocol';
import type { MessageSender, SendingMessage, SendPermit, SenderFeatures, SentMessage } from '@curlew/protocol';
import { remoteIdOf } from './map.ts';
import { smsNumber } from './number.ts';
import type { ModemPort } from './port.ts';

/** Curlew's own cap, not the network's: the modem splits a longer text into parts and each is billed. */
export const SMS_MAX_MESSAGE_CHARS = 1000;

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

  constructor(port: ModemPort, permit: SendPermit, now: () => number = Date.now) {
    this.port = port;
    this.permit = permit;
    this.now = now;
  }

  async send(message: SendingMessage): Promise<SentMessage> {
    const target = smsNumber(message.to, (await this.port.dialingCode?.()) ?? null);
    if (target === null) {
      throw new Error(
        fmt(_('{to} is not a number Curlew can send to — use a country code or a short code — nothing was sent'), {
          to: message.to,
        }),
      );
    }
    const granted = this.permit.addresses.some((a) => normalizeAddress('phone', a) === target);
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
    await this.port.send(target, message.text);
    const at = this.now();
    return {
      target: message.to,
      id: `out-${remoteIdOf({ number: target, text: message.text } as never, at)}`,
      sentAt: new Date(at).toISOString(),
      chatRemoteId: target,
      encrypted: false,
    };
  }

  async close(): Promise<void> {
    await this.port.close();
  }
}
