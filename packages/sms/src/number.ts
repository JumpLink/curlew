/**
 * The number an SMS goes to. Pure.
 *
 * Three shapes are sendable: an international number (`+49 …`, `0049 …`), a short code (`12345`,
 * the number a service or a bank answers on), and a national number (`0151 …`) when the modem's
 * country is known. A national number with no known country is refused: a text to a wrong country
 * costs money.
 */

import { normalizeAddress } from '@curlew/protocol';

/** Short codes are 3–6 digits with no trunk prefix; national numbers start with 0 or are longer. */
const SHORT_CODE = /^[1-9]\d{2,5}$/;

export function isShortCode(canonical: string): boolean {
  return SHORT_CODE.test(canonical);
}

/**
 * The canonical number to hand to the modem, or null when it cannot be sent to.
 * `dialingCode` is the modem's own country as a calling code (`+49`), or null when unknown.
 */
export function smsNumber(raw: string, dialingCode: string | null): string | null {
  const canonical = normalizeAddress('phone', raw);
  if (canonical === null) return null;
  if (canonical.startsWith('+') || isShortCode(canonical)) return canonical;
  if (dialingCode === null || !/^\+\d{1,4}$/.test(dialingCode)) return null;
  const national = canonical.replace(/^0/, '');
  return national === '' ? null : `${dialingCode}${national}`;
}

/** The first three digits of a 3GPP operator code (MCC) to a calling code. A partial table: an unlisted MCC means "unknown". */
const MCC_DIALING_CODE: Readonly<Record<string, string>> = {
  '204': '+31',
  '208': '+33',
  '214': '+34',
  '222': '+39',
  '228': '+41',
  '232': '+43',
  '234': '+44',
  '235': '+44',
  '260': '+48',
  '262': '+49',
  '310': '+1',
  '311': '+1',
  '312': '+1',
  '313': '+1',
  '316': '+1',
};

/** `26201` (the SIM's MCC + MNC) to `+49`; null for an empty or unlisted code. */
export function dialingCodeOfOperator(operatorCode: string): string | null {
  return MCC_DIALING_CODE[operatorCode.trim().slice(0, 3)] ?? null;
}
