/**
 * The line under the composer that says what a text costs as SMS. Pure.
 *
 * Every part is billed and takes its time to go out, and one emoji more than halves what fits, so
 * the person sees it before sending. A short text says nothing: it is one SMS either way.
 */

import { _, _n, fmt } from '@curlew/protocol';
import { SMS_MAX_MESSAGE_CHARS, SMS_MAX_PARTS, smsParts } from '@curlew/sms/parts';

/** From this many characters left in a first SMS, the next one is worth announcing. */
const NEARLY_FULL = 10;

/** The line for `text` as it would be sent through `backend`; '' for none. */
export function smsCounterLine(backend: string | undefined, text: string): string {
  if (backend !== 'sms') return '';
  // The composer sends the text trimmed.
  const body = text.trim();
  const { parts, remaining } = smsParts(body);
  if (parts > SMS_MAX_PARTS || [...body].length > SMS_MAX_MESSAGE_CHARS) return _('Too long to send as SMS');
  if (parts === 0 || (parts === 1 && remaining > NEARLY_FULL)) return '';
  // TRANSLATORS: how many SMS the text is sent as, and what the last of them can still take.
  const line = _n(
    '{parts} SMS, {remaining} character left',
    '{parts} SMS, {remaining} characters left',
    remaining,
  );
  return fmt(line, { parts, remaining });
}
