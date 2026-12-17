/**
 * `sms:` and `smsto:` links (RFC 5724, and the `smsto:` form Android apps write): who to text and
 * what to put into the composer. Pure, so the shapes are pinned on Node and GJS without a window.
 *
 * Nothing here sends. A link only opens a conversation with the text filled in, and the person
 * decides; a link is written by whoever made the web page or the QR code.
 */

import { normalizeAddress } from '@curlew/protocol';

export interface SmsLink {
  /** The recipients as written (separators kept for the title), each a usable phone number. */
  numbers: string[];
  /** The text to put into the composer; '' for none. */
  body: string;
}

/** Longest text a link may prefill: more than any SMS, less than a page someone pasted by mistake. */
export const SMS_LINK_MAX_BODY = 2000;

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    // A stray `%` is kept as written rather than losing the whole link.
    return part;
  }
}

/** The `body` field of a query (`body=…&…`), decoded; '' when absent. */
function bodyOf(query: string): string {
  for (const field of query.split('&')) {
    const at = field.indexOf('=');
    const name = (at === -1 ? field : field.slice(0, at)).toLowerCase();
    if (name === 'body') return decode(at === -1 ? '' : field.slice(at + 1));
  }
  return '';
}

/** One `telephone-subscriber` (RFC 3966): the number before any `;parameter`, or null if it is none. */
function recipient(raw: string): string | null {
  const number = decode(raw).split(';')[0]!.trim();
  return normalizeAddress('phone', number) === null ? null : number;
}

/** Read a link; null when it is not an `sms:`/`smsto:` link at all. */
export function parseSmsLink(uri: string): SmsLink | null {
  const m = /^(sms|smsto):(.*)$/is.exec(uri.trim());
  if (!m) return null;
  const smsto = m[1]!.toLowerCase() === 'smsto';
  let rest = m[2]!.replace(/^\/\//, '');
  let body = '';
  const q = rest.indexOf('?');
  if (q !== -1) {
    body = bodyOf(rest.slice(q + 1));
    rest = rest.slice(0, q);
  } else if (/&body=/i.test(rest)) {
    // iOS writes `sms:+49…&body=…`.
    const at = rest.search(/&body=/i);
    body = bodyOf(rest.slice(at + 1));
    rest = rest.slice(0, at);
  } else if (smsto) {
    // `smsto:<number>:<text>`: the number has no colon of its own.
    const colon = rest.indexOf(':');
    if (colon !== -1) {
      body = decode(rest.slice(colon + 1));
      rest = rest.slice(0, colon);
    }
  }
  const numbers = rest
    .split(',')
    .map(recipient)
    .filter((n): n is string => n !== null);
  return { numbers, body: [...body].slice(0, SMS_LINK_MAX_BODY).join('') };
}
