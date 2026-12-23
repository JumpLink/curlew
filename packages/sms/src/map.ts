/**
 * Turn what a modem holds into what the index stores. Pure.
 */

import { _, type ChatPeer, type DeliveryEvent, normalizeAddress } from '@curlew/protocol';
import { type ModemSms, SmsPduType, SmsState } from './port.ts';

export type SmsClass =
  /** A complete incoming text: hand it over. */
  | 'incoming'
  /** Still arriving in parts: look again when the modem says it is complete. */
  | 'partial'
  /** A delivery report: marks our sent text delivered or failed, then deleted. */
  | 'status-report'
  /** A WAP push (an MMS notification): not ours, left for the MMS daemon. */
  | 'binary'
  /** Our own outgoing copy or anything else: not touched. */
  | 'other';

export function classify(sms: ModemSms): SmsClass {
  if (sms.pduType === SmsPduType.STATUS_REPORT) return 'status-report';
  if (sms.pduType !== SmsPduType.DELIVER) return 'other';
  if (sms.state === SmsState.RECEIVING) return 'partial';
  if (sms.state !== SmsState.RECEIVED) return 'other';
  if (sms.text === '' && sms.data.length > 0) return 'binary';
  return 'incoming';
}

/** `2026-11-08T01:02:03+01` (ModemManager's short offset) to Unix milliseconds; null when unreadable. */
export function parseTimestamp(value: string): number | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(value.trim());
  if (!m) return null;
  let zone = m[2] ?? 'Z';
  if (/^[+-]\d{2}$/.test(zone)) zone += ':00';
  else if (/^[+-]\d{4}$/.test(zone)) zone = `${zone.slice(0, 3)}:${zone.slice(3)}`;
  const ms = Date.parse(`${m[1]}${zone}`);
  return Number.isNaN(ms) ? null : ms;
}

/** FNV-1a, 32 bit: an id that is the same on every delivery of the same text, not a security hash. */
function fnv(text: string): string {
  let h = 0x811c9dc5;
  for (const ch of new TextEncoder().encode(text)) h = Math.imul(h ^ ch, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/**
 * The chat an SMS belongs to: the number in its canonical form, or — for a sender that is a name
 * and cannot be answered ("DHL") — that name, marked so it never collides with a number.
 */
export function chatIdOf(number: string): { chatRemoteId: string; reachable: boolean } {
  const phone = normalizeAddress('phone', number);
  return phone === null
    ? { chatRemoteId: `name:${number.trim()}`, reachable: false }
    : { chatRemoteId: phone, reachable: true };
}

/**
 * The same text from the same number at the same second has the same id however often the modem
 * hands it over, so a delivery that was not acknowledged lands on the stored copy, not beside it.
 */
export function remoteIdOf(sms: ModemSms, sentAtMs: number): string {
  return `in-${sentAtMs}-${fnv(`${sms.number}\n${sms.text}`)}`;
}

export function peerOf(number: string): ChatPeer {
  const { chatRemoteId, reachable } = chatIdOf(number);
  return {
    remoteId: chatRemoteId,
    displayName: reachable ? null : number.trim(),
    addresses: reachable ? [{ kind: 'phone', value: chatRemoteId }] : [],
    bot: false,
  };
}

/**
 * How long the missing parts of a text may take, from the network's timestamp of the first: a
 * network keeps trying a phone it cannot reach for days.
 */
export const PARTIAL_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
/**
 * And at least this long under our eyes: a phone that was off for a week gets the rest only after
 * it is back on, when the timestamp alone would call the text lost already.
 */
export const PARTIAL_GRACE_MS = 60 * 60 * 1000;

/** When a text still in parts, first seen at `seenAt`, counts as never coming complete. */
export function partialDeadline(sms: ModemSms, seenAt: number): number {
  return Math.max((parseTimestamp(sms.timestamp) ?? seenAt) + PARTIAL_KEEP_MS, seenAt + PARTIAL_GRACE_MS);
}

/**
 * The events of a text whose missing parts never came: a note in its place, because the modem
 * tells who wrote it but not the parts it has, and the person can only ask for it again.
 */
export function incompleteEvents(sms: ModemSms, now: number): DeliveryEvent[] {
  return incomingEvents(
    { ...sms, text: _('Part of this message never arrived, so it cannot be shown. Ask for it to be sent again.') },
    now,
  );
}

/** The events of one complete incoming SMS. `now` stands in for a timestamp the modem did not give. */
export function incomingEvents(sms: ModemSms, now: number): DeliveryEvent[] {
  const { chatRemoteId } = chatIdOf(sms.number);
  const peer = peerOf(sms.number);
  const at = parseTimestamp(sms.timestamp) ?? now;
  return [
    { type: 'chat', chat: { remoteId: chatRemoteId, kind: 'direct', title: peer.displayName, members: [peer] } },
    {
      type: 'message',
      chatRemoteId,
      chatKind: 'direct',
      message: {
        remoteId: remoteIdOf(sms, at),
        seq: at,
        sentAt: new Date(at).toISOString(),
        editedAt: null,
        sender: peer,
        fromSelf: false,
        text: sms.text,
        hasAttachments: false,
        replyToRemoteId: null,
        threadRemoteId: null,
      },
      seen: false,
    },
  ];
}
