import { describe, expect, it } from '@gjsify/unit';

import { parseSmsLink, SMS_LINK_MAX_BODY } from '../../../src/window/sms-link-model.ts';

export default async () => {
  await describe('sms: links', async () => {
    await it('reads a number and a body (RFC 5724)', async () => {
      expect(parseSmsLink('sms:+491510000000?body=Hallo%20Welt')).toStrictEqual({
        numbers: ['+491510000000'],
        body: 'Hallo Welt',
      });
      expect(parseSmsLink('SMS:+491510000000')).toStrictEqual({ numbers: ['+491510000000'], body: '' });
    });

    await it('reads several recipients and drops what is no number', async () => {
      expect(
        parseSmsLink('sms:+491510000000,0152%201111111;phone-context=x,hello?body=a')?.numbers,
      ).toStrictEqual(['+491510000000', '0152 1111111']);
    });

    await it('opens with no recipient when the link names none', async () => {
      expect(parseSmsLink('sms:?body=Hi')).toStrictEqual({ numbers: [], body: 'Hi' });
      expect(parseSmsLink('sms:')).toStrictEqual({ numbers: [], body: '' });
    });

    await it('reads the iOS and Android forms', async () => {
      expect(parseSmsLink('sms:+491510000000&body=Hi%20there')).toStrictEqual({
        numbers: ['+491510000000'],
        body: 'Hi there',
      });
      expect(parseSmsLink('smsto:+491510000000:Hi there')).toStrictEqual({
        numbers: ['+491510000000'],
        body: 'Hi there',
      });
      expect(parseSmsLink('sms://+491510000000?body=x')?.numbers).toStrictEqual(['+491510000000']);
    });

    await it('ignores other fields, keeps a stray percent, and caps the body', async () => {
      expect(parseSmsLink('sms:0151?foo=1&BODY=a%26b&body=second')?.body).toBe('a&b');
      expect(parseSmsLink('sms:+491510000000?body=100%')?.body).toBe('100%');
      const long = parseSmsLink(`sms:+491510000000?body=${'x'.repeat(SMS_LINK_MAX_BODY + 50)}`);
      expect(long?.body.length).toBe(SMS_LINK_MAX_BODY);
    });

    await it('is null for any other scheme', async () => {
      expect(parseSmsLink('mailto:a@example.org')).toBeNull();
      expect(parseSmsLink('tel:+491510000000')).toBeNull();
    });
  });
};
