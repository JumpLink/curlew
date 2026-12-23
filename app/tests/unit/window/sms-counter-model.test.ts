import { describe, expect, it } from '@gjsify/unit';

import { smsCounterLine } from '../../../src/window/sms-counter-model.ts';

export default async () => {
  await describe('sms counter', async () => {
    await it('says nothing for another protocol, no text or a short one', async () => {
      expect(smsCounterLine('xmpp', 'a'.repeat(500))).toBe('');
      expect(smsCounterLine(undefined, 'a'.repeat(500))).toBe('');
      expect(smsCounterLine('sms', '')).toBe('');
      expect(smsCounterLine('sms', 'a'.repeat(149))).toBe('');
    });

    await it('counts down the end of the first SMS and every further one', async () => {
      expect(smsCounterLine('sms', 'a'.repeat(150))).toBe('1 SMS, 10 characters left');
      expect(smsCounterLine('sms', 'a'.repeat(159))).toBe('1 SMS, 1 character left');
      expect(smsCounterLine('sms', 'a'.repeat(161))).toBe('2 SMS, 145 characters left');
      // One emoji, and the whole text takes the wide encoding.
      expect(smsCounterLine('sms', `${'a'.repeat(100)}🙂`)).toBe('2 SMS, 32 characters left');
    });

    await it('counts the text as it is sent, without the blanks around it', async () => {
      expect(smsCounterLine('sms', `  ${'a'.repeat(140)}${' '.repeat(40)}`)).toBe('');
    });

    await it('says when the send would be refused', async () => {
      expect(smsCounterLine('sms', 'a'.repeat(1000))).toBe('7 SMS, 71 characters left');
      expect(smsCounterLine('sms', 'a'.repeat(1001))).toBe('Too long to send as SMS');
      expect(smsCounterLine('sms', '🙂'.repeat(600))).toBe('Too long to send as SMS');
    });
  });
};
