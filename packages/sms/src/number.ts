/**
 * The number an SMS goes to. Pure.
 *
 * Three shapes are sendable: an international number (`+49 …`, `0049 …`), a short code (`12345`,
 * the number a service or a bank answers on), and a national number (`0151 …`) when the country
 * is known: the SIM's home network, else the network the phone is on, else the region of the
 * locale. A national number with no known country is refused: a text to a wrong country costs
 * money.
 */

import { normalizeAddress } from '@curlew/protocol';
import { MCC_CALLING_CODE, REGION_CALLING_CODE } from './calling-codes.ts';

/** Short codes are 3–6 digits with no trunk prefix; national numbers start with 0 or are longer. */
const SHORT_CODE = /^[1-9]\d{2,5}$/;

export function isShortCode(canonical: string): boolean {
  return SHORT_CODE.test(canonical);
}

/**
 * The trunk prefix a national number starts with, by calling code, where it is not `0`. Italy and
 * San Marino have none: the leading 0 of a landline is part of the number (`+39 06 …`).
 */
const TRUNK_PREFIX: Readonly<Record<string, string>> = {
  '1': '1',
  '7': '8',
  '36': '06',
  '39': '',
  '375': '80',
  '378': '',
};

/**
 * The canonical number to hand to the modem, or null when it cannot be sent to.
 * `dialingCode` is the country as a calling code (`+49`), or null when unknown.
 */
export function smsNumber(raw: string, dialingCode: string | null): string | null {
  const canonical = normalizeAddress('phone', raw);
  if (canonical === null) return null;
  if (canonical.startsWith('+') || isShortCode(canonical)) return canonical;
  if (dialingCode === null || !/^\+\d{1,4}$/.test(dialingCode)) return null;
  const trunk = TRUNK_PREFIX[dialingCode.slice(1)] ?? '0';
  const national = trunk !== '' && canonical.startsWith(trunk) ? canonical.slice(trunk.length) : canonical;
  return national === '' ? null : `${dialingCode}${national}`;
}

/** `26201` (an MCC + MNC, or an IMSI) to `+49`; null for an empty or unlisted code. */
export function dialingCodeOfOperator(operatorCode: string): string | null {
  const code = MCC_CALLING_CODE[operatorCode.trim().slice(0, 3)];
  return code ? `+${code}` : null;
}

/**
 * The calling code of the locale's region: `de_DE.UTF-8` gives `+49`. Only the region counts,
 * never the language — German is spoken in three countries. `LC_ALL` overrides `LC_TELEPHONE`,
 * which overrides `LANG`, as in POSIX; `C`, `POSIX` and a locale without a region give null.
 */
export function dialingCodeOfLocale(env: Readonly<Record<string, string | undefined>>): string | null {
  const locale = [env.LC_ALL, env.LC_TELEPHONE, env.LANG].find((value) => value !== undefined && value !== '');
  const region = /^[a-z]{2,3}_([A-Z]{2})\b/.exec(locale ?? '')?.[1];
  const code = region ? REGION_CALLING_CODE[region] : undefined;
  return code ? `+${code}` : null;
}
