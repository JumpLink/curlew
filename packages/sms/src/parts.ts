/**
 * How many SMS a text becomes, counted the way ModemManager encodes it. Pure.
 *
 * A text whose every character is in the GSM 7-bit default alphabet (3GPP TS 23.038) goes as
 * GSM-7: 160 septets in one SMS, 153 per part once a header joins the parts; a character of the
 * extension table (`€`, `[`, …) takes two. Any other character (`„`, `—`, an emoji) switches the
 * whole text to UTF-16: 70 units in one SMS, 67 per part; an emoji takes two. ModemManager never
 * cuts a character in two (`mm_charset_util_split_text`), so a part may go out one unit short, and
 * the length alone does not give the number of parts.
 */

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENSION = '\f^{}\\[~]|€';

const BASIC = new Set(GSM7_BASIC);
const EXTENSION = new Set(GSM7_EXTENSION);

export interface SmsParts {
  encoding: 'gsm7' | 'ucs2';
  /** How many SMS the text is sent as; 0 for an empty text. */
  parts: number;
  /** What the last part can still take before one more is needed. */
  remaining: number;
}

export function smsParts(text: string): SmsParts {
  const chars = [...text];
  const gsm7 = chars.every((char) => BASIC.has(char) || EXTENSION.has(char));
  const encoding = gsm7 ? 'gsm7' : 'ucs2';
  const [single, multi] = gsm7 ? [160, 153] : [70, 67];
  let total = 0;
  let full = 0;
  let last = 0;
  for (const char of chars) {
    const width = gsm7 ? (EXTENSION.has(char) ? 2 : 1) : char.length;
    total += width;
    if (last + width > multi) {
      full += 1;
      last = 0;
    }
    last += width;
  }
  if (total <= single) return { encoding, parts: total === 0 ? 0 : 1, remaining: single - total };
  return { encoding, parts: full + 1, remaining: multi - last };
}

/** Curlew's own cap, not the network's: the modem splits a longer text into parts and each is billed. */
export const SMS_MAX_MESSAGE_CHARS = 1000;

/**
 * Curlew's cap in parts: 1000 characters outside the GSM alphabet. More is refused, because every
 * part is billed and, over IMS on the 6T, takes about a minute to go out.
 */
export const SMS_MAX_PARTS = 15;

/** One SMS, measured on the 6T: well under a second, but a busy network can take minutes. */
export const SEND_TIMEOUT_MS = 300_000;
/** Each further part, measured on the 6T at about 63 s over IMS; with headroom. */
export const PART_TIMEOUT_MS = 90_000;

/** How long to wait for ModemManager to report a text of `parts` SMS sent. */
export function sendTimeoutMs(parts: number): number {
  return SEND_TIMEOUT_MS + Math.max(0, parts - 1) * PART_TIMEOUT_MS;
}
