/**
 * How many SMS a text becomes, counted the way ModemManager encodes it. Pure.
 *
 * A text whose every character is in the GSM 7-bit default alphabet (3GPP TS 23.038) goes as
 * GSM-7: 160 septets in one SMS, 153 per part once a header joins the parts; a character of the
 * extension table (`€`, `[`, …) takes two. Any other character (`„`, `—`, an emoji) switches the
 * whole text to UCS-2: 70 UTF-16 units in one SMS, 67 per part.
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
  let septets = 0;
  let gsm7 = true;
  for (const char of text) {
    if (BASIC.has(char)) septets += 1;
    else if (EXTENSION.has(char)) septets += 2;
    else {
      gsm7 = false;
      break;
    }
  }
  const [length, single, multi] = gsm7 ? [septets, 160, 153] : [text.length, 70, 67];
  if (length === 0) return { encoding: gsm7 ? 'gsm7' : 'ucs2', parts: 0, remaining: single };
  const parts = length <= single ? 1 : Math.ceil(length / multi);
  const capacity = parts === 1 ? single : parts * multi;
  return { encoding: gsm7 ? 'gsm7' : 'ucs2', parts, remaining: capacity - length };
}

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
