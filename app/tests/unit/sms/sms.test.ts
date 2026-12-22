import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from '@gjsify/unit';

import type { DeliveryEvent, SendPermit } from '@curlew/protocol';
import { isDeliveryBackend, isSendBackend, validateManifest } from '@curlew/protocol';
import {
  classify,
  deliveryOutcome,
  dialingCodeOfLocale,
  dialingCodeOfOperator,
  fileReferences,
  MAX_REFERENCES,
  memoryReferences,
  REFERENCE_TTL_MS,
  isShortCode,
  ModemFailedReason,
  modemReady,
  type ModemPort,
  ModemState,
  ModemUnusableError,
  type ModemSms,
  parseTimestamp,
  PARTIAL_GRACE_MS,
  PARTIAL_KEEP_MS,
  partialDeadline,
  SMS_ACCOUNT_ID,
  SMS_MANIFEST,
  SMS_MAX_MESSAGE_CHARS,
  SMS_MAX_PARTS,
  sendTimeoutMs,
  smsParts,
  SmsBackend,
  SmsSession,
  SmsPduType,
  smsNumber,
  SmsState,
  SmsTransientError,
  unusableReason,
} from '@curlew/sms';
import { OUTBOX_CLAIM_MS } from '@curlew/store';
import { SMS_MAX_MESSAGE_CHARS as CORE_LIMIT } from '../../../src/core/actions/messaging.ts';

// A fake modem in memory. All numbers and texts are synthetic.

const ANNA = '+49 000 0000001';
const ANNA_CANON = '+490000000001';

function sms(path: string, over: Partial<ModemSms> = {}): ModemSms {
  return {
    path,
    state: SmsState.RECEIVED,
    pduType: SmsPduType.DELIVER,
    number: ANNA,
    text: 'hello',
    data: new Uint8Array(),
    timestamp: '2026-11-08T01:02:03+01',
    ...over,
  };
}

class FakeModem implements ModemPort {
  held: ModemSms[];
  removed: string[] = [];
  sent: Array<{ number: string; text: string }> = [];
  closed = false;
  country: string | null = null;
  failWith: unknown = null;
  /** The TP-MR the next send reports. */
  reference: number | null = null;
  private listener: ((s: ModemSms) => void) | null = null;
  private goneListener: (() => void) | null = null;
  constructor(held: ModemSms[] = []) {
    this.held = held;
  }
  async list() {
    return [...this.held];
  }
  onAdded(listener: (s: ModemSms) => void) {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }
  async send(number: string, text: string) {
    if (this.failWith !== null) throw this.failWith;
    this.sent.push({ number, text });
    return this.reference;
  }
  onGone(listener: () => void) {
    this.goneListener = listener;
    return () => {
      this.goneListener = null;
    };
  }
  async dialingCode() {
    return this.country;
  }
  async remove(path: string) {
    this.removed.push(path);
    this.held = this.held.filter((s) => s.path !== path);
  }
  async close() {
    this.closed = true;
  }
  arrive(s: ModemSms) {
    this.held.push(s);
    this.listener?.(s);
  }
  vanish() {
    this.goneListener?.();
  }
}

const backendOf = (modem: ModemPort | null) =>
  new SmsBackend({ settings: {}, env: {}, secretsDir: '/nonexistent' }, async () => modem);

const NO_SIM = unusableReason(ModemState.FAILED, ModemFailedReason.SIM_MISSING);
const unusableBackend = () =>
  new SmsBackend({ settings: {}, env: {}, secretsDir: '/nonexistent' }, async () => {
    throw new ModemUnusableError(NO_SIM);
  });

const messagesOf = (events: DeliveryEvent[]) => events.flatMap((e) => (e.type === 'message' ? [e] : []));

export default async () => {
  await describe('sms manifest and ports', async () => {
    await it('is a valid delivery-only manifest and the backend has both ports', async () => {
      expect(validateManifest(SMS_MANIFEST).length).toBe(0);
      expect(SMS_MANIFEST.syncModel).toBe('delivery-only');
      const backend = backendOf(new FakeModem());
      expect(isDeliveryBackend(backend)).toBe(true);
      expect(isSendBackend(backend)).toBe(true);
    });

    await it('keeps the core limit and the package limit together', async () => {
      expect(CORE_LIMIT).toBe(SMS_MAX_MESSAGE_CHARS);
    });
  });

  await describe('sms mapping', async () => {
    await it('parses ModemManager timestamps with a short offset', async () => {
      expect(parseTimestamp('2026-11-08T01:02:03+01')).toBe(Date.parse('2026-11-08T00:02:03Z'));
      expect(parseTimestamp('2026-11-08T01:02:03+0530')).toBe(Date.parse('2026-11-07T19:32:03Z'));
      expect(parseTimestamp('')).toBe(null);
    });

    await it('classifies what the modem holds', async () => {
      expect(classify(sms('a'))).toBe('incoming');
      expect(classify(sms('a', { state: SmsState.RECEIVING }))).toBe('partial');
      expect(classify(sms('a', { pduType: SmsPduType.STATUS_REPORT }))).toBe('status-report');
      expect(classify(sms('a', { text: '', data: new Uint8Array([1]) }))).toBe('binary');
      expect(classify(sms('a', { pduType: SmsPduType.SUBMIT, state: SmsState.SENT }))).toBe('other');
    });
  });

  await describe('sms numbers', async () => {
    await it('recognizes short codes and nothing longer or national', async () => {
      expect(isShortCode('55555')).toBe(true);
      expect(isShortCode('123')).toBe(true);
      expect(isShortCode('1234567')).toBe(false);
      expect(isShortCode('0151')).toBe(false);
      expect(isShortCode('+490000000001')).toBe(false);
    });

    await it('keeps a short code and an international number whatever the country', async () => {
      expect(smsNumber('55 555', null)).toBe('55555');
      expect(smsNumber('55555', '+49')).toBe('55555');
      expect(smsNumber('+49 000 0000001', null)).toBe('+490000000001');
      expect(smsNumber('0049 000 0000001', '+43')).toBe('+490000000001');
    });

    await it('gives a national number the modem country, or refuses it without one', async () => {
      expect(smsNumber('030 1234567', '+49')).toBe('+49301234567');
      expect(smsNumber('030 1234567', null)).toBe(null);
      expect(smsNumber('030 1234567', 'DE')).toBe(null);
      expect(smsNumber('ExampleShop', '+49')).toBe(null);
      expect(smsNumber('', '+49')).toBe(null);
    });

    await it('reads a calling code from an operator code, null when unknown', async () => {
      expect(dialingCodeOfOperator('26201')).toBe('+49');
      expect(dialingCodeOfOperator('')).toBe(null);
      expect(dialingCodeOfOperator('99999')).toBe(null);
      // The full table, an IMSI too; an MCC two calling codes share stays unknown.
      expect(dialingCodeOfOperator('20404')).toBe('+31');
      expect(dialingCodeOfOperator('262021234567890')).toBe('+49');
      expect(dialingCodeOfOperator('50501')).toBe('+61');
      expect(dialingCodeOfOperator('425010')).toBe(null);
    });

    await it('drops the trunk prefix the country uses, and keeps it where it is part of the number', async () => {
      expect(smsNumber('06 5550100', '+39')).toBe('+39065550100');
      expect(smsNumber('06 30 5550100', '+36')).toBe('+36305550100');
      expect(smsNumber('8 912 5550100', '+7')).toBe('+79125550100');
      expect(smsNumber('1 202 5550100', '+1')).toBe('+12025550100');
      expect(smsNumber('202 5550100', '+1')).toBe('+12025550100');
    });

    await it('reads the calling code from the locale region, never the language', async () => {
      expect(dialingCodeOfLocale({ LANG: 'de_DE.UTF-8' })).toBe('+49');
      expect(dialingCodeOfLocale({ LANG: 'de_AT.UTF-8' })).toBe('+43');
      expect(dialingCodeOfLocale({ LANG: 'de_DE.UTF-8', LC_TELEPHONE: 'de_CH.UTF-8' })).toBe('+41');
      expect(dialingCodeOfLocale({ LC_ALL: 'en_GB.UTF-8', LC_TELEPHONE: 'de_CH.UTF-8' })).toBe('+44');
      expect(dialingCodeOfLocale({ LC_ALL: '', LANG: 'fr_FR' })).toBe('+33');
      expect(dialingCodeOfLocale({ LANG: 'C.UTF-8' })).toBe(null);
      expect(dialingCodeOfLocale({ LANG: 'de' })).toBe(null);
      expect(dialingCodeOfLocale({})).toBe(null);
    });

    await it('counts parts as ModemManager encodes them', async () => {
      expect(smsParts('')).toStrictEqual({ encoding: 'gsm7', parts: 0, remaining: 160 });
      expect(smsParts('a'.repeat(160))).toStrictEqual({ encoding: 'gsm7', parts: 1, remaining: 0 });
      expect(smsParts('a'.repeat(161))).toStrictEqual({ encoding: 'gsm7', parts: 2, remaining: 145 });
      // Umlauts are in the GSM alphabet; the euro sign takes two septets.
      expect(smsParts('ä'.repeat(160)).encoding).toBe('gsm7');
      expect(smsParts('€'.repeat(80))).toStrictEqual({ encoding: 'gsm7', parts: 1, remaining: 0 });
      // One character outside it, and the whole text is UCS-2; an emoji is two units.
      expect(smsParts(`„${'a'.repeat(69)}`)).toStrictEqual({ encoding: 'ucs2', parts: 1, remaining: 0 });
      expect(smsParts(`„${'a'.repeat(70)}`)).toStrictEqual({ encoding: 'ucs2', parts: 2, remaining: 63 });
      expect(smsParts('🙂'.repeat(35)).parts).toBe(1);
      // No character is cut in two, so a part may go out one unit short.
      expect(smsParts('🙂'.repeat(100))).toStrictEqual({ encoding: 'ucs2', parts: 4, remaining: 65 });
      expect(smsParts(`${'a'.repeat(152)}€${'a'.repeat(151)}`)).toStrictEqual({
        encoding: 'gsm7',
        parts: 2,
        remaining: 0,
      });
      expect(smsParts(`${'a'.repeat(152)}€${'a'.repeat(152)}`).parts).toBe(3);
      // The text measured on the 6T: 601 UCS-2 units went out as 9 parts.
      expect(smsParts(`—${'a'.repeat(600)}`).parts).toBe(9);
    });

    await it('waits longer for a longer text, never past the outbox claim', async () => {
      expect(sendTimeoutMs(1)).toBe(300_000);
      expect(sendTimeoutMs(9) > 9 * 63_000).toBe(true);
      expect(sendTimeoutMs(SMS_MAX_PARTS) < OUTBOX_CLAIM_MS).toBe(true);
      expect(smsParts('„'.repeat(SMS_MAX_MESSAGE_CHARS)).parts).toBe(SMS_MAX_PARTS);
    });
  });

  await describe('sms receiving', async () => {
    await it('hands over the stored texts and deletes them only at the next batch', async () => {
      const modem = new FakeModem([
        sms('/s/1'),
        sms('/s/2', { state: SmsState.RECEIVING, text: 'half' }),
        sms('/s/3', { text: '', data: new Uint8Array([1, 2]) }),
        sms('/s/4', { pduType: SmsPduType.STATUS_REPORT }),
      ]);
      const session = await backendOf(modem).connect(SMS_ACCOUNT_ID, { mode: 'catch-up' });
      const batch = (await session.nextBatch()) ?? [];
      const messages = messagesOf(batch);
      expect(messages.length).toBe(1);
      expect(messages[0].chatRemoteId).toBe(ANNA_CANON);
      expect(messages[0].message.text).toBe('hello');
      expect(messages[0].message.sentAt).toBe('2026-11-08T00:02:03.000Z');
      expect(modem.removed.length).toBe(0);
      expect(await session.nextBatch()).toBe(null);
      expect(modem.removed).toStrictEqual(['/s/1', '/s/4']);
      // The partial one and the MMS notification stay on the modem.
      expect(modem.held.map((s) => s.path)).toStrictEqual(['/s/2', '/s/3']);
      expect(session.outcome().caughtUp).toBe(true);
      await session.close();
      expect(modem.closed).toBe(true);
    });

    await it('gives the same text the same remote id when it comes again', async () => {
      const first = await backendOf(new FakeModem([sms('/s/1')])).connect(SMS_ACCOUNT_ID, {
        mode: 'catch-up',
      });
      const second = await backendOf(new FakeModem([sms('/s/9')])).connect(SMS_ACCOUNT_ID, {
        mode: 'catch-up',
      });
      const a = messagesOf((await first.nextBatch()) ?? [])[0].message.remoteId;
      const b = messagesOf((await second.nextBatch()) ?? [])[0].message.remoteId;
      expect(a).toBe(b);
    });

    await it('files a sender that is a name under a name that is not a number', async () => {
      const modem = new FakeModem([sms('/s/1', { number: 'ExampleShop' })]);
      const session = await backendOf(modem).connect(SMS_ACCOUNT_ID, { mode: 'catch-up' });
      const [m] = messagesOf((await session.nextBatch()) ?? []);
      expect(m.chatRemoteId).toBe('name:ExampleShop');
      expect(m.message.sender?.addresses.length).toBe(0);
    });

    await it('files a short-code sender under its number, which can be answered', async () => {
      const modem = new FakeModem([sms('/s/1', { number: '55555' })]);
      const session = await backendOf(modem).connect(SMS_ACCOUNT_ID, { mode: 'catch-up' });
      const [m] = messagesOf((await session.nextBatch()) ?? []);
      expect(m.chatRemoteId).toBe('55555');
      expect(m.message.sender?.addresses.length).toBe(1);
    });

    await it('follows: delivers a text that arrives later, then ends on close', async () => {
      const modem = new FakeModem();
      const session = await backendOf(modem).connect(SMS_ACCOUNT_ID, { mode: 'follow' });
      const pending = session.nextBatch();
      modem.arrive(sms('/s/5', { text: 'later' }));
      const batch = (await pending) ?? [];
      expect(messagesOf(batch)[0].message.text).toBe('later');
      const last = session.nextBatch();
      await session.close();
      expect(await last).toBe(null);
      expect(modem.removed).toStrictEqual(['/s/5']);
    });

    await it('leaves a note for a text whose missing parts never came, and deletes it', async () => {
      const partial = sms('/s/6', { state: SmsState.RECEIVING, text: '' });
      const modem = new FakeModem([partial]);
      let clock = Date.parse('2026-11-08T00:02:04Z');
      const session = new SmsSession(modem, 'follow', () => clock);
      const pending = session.nextBatch();
      await new Promise((resolve) => setTimeout(resolve, 10));
      // Something else arrives after the deadline: the overdue text is looked at then, too.
      clock += PARTIAL_KEEP_MS;
      modem.arrive(sms('/s/7', { text: 'later' }));
      expect(messagesOf((await pending) ?? [])[0].message.text).toBe('later');
      const [note] = messagesOf((await session.nextBatch()) ?? []);
      expect(note.chatRemoteId).toBe(ANNA_CANON);
      expect((note.message.text ?? '').length > 0).toBe(true);
      expect(note.message.sentAt).toBe('2026-11-08T00:02:03.000Z');
      expect(modem.removed).toStrictEqual(['/s/7']);
      const last = session.nextBatch();
      await session.close();
      expect(await last).toBe(null);
      expect(modem.removed).toStrictEqual(['/s/7', '/s/6']);
    });

    await it('wakes by itself when a text in parts is overdue', async () => {
      const seen = Date.parse('2026-12-01T00:00:00Z');
      const modem = new FakeModem([sms('/s/6', { state: SmsState.RECEIVING, text: '' })]);
      // The parts are weeks late, but this session has seen the text for less than an hour.
      const started = Date.now();
      let asked = 0;
      const session = new SmsSession(modem, 'follow', () =>
        asked++ === 0 ? seen : seen + PARTIAL_GRACE_MS - 40 + (Date.now() - started),
      );
      expect(messagesOf((await session.nextBatch()) ?? []).length).toBe(1);
      expect(Date.now() - started >= 40).toBe(true);
      await session.close();
    });

    await it('gives the rest of an old text an hour to come', async () => {
      const text = sms('/s/6', { state: SmsState.RECEIVING });
      const seen = Date.parse('2026-12-01T00:00:00Z');
      expect(partialDeadline(text, seen)).toBe(seen + PARTIAL_GRACE_MS);
      const sent = Date.parse('2026-11-08T00:02:03Z');
      expect(partialDeadline(text, sent + 1000)).toBe(sent + PARTIAL_KEEP_MS);
      expect(partialDeadline({ ...text, timestamp: '' }, seen)).toBe(seen + PARTIAL_KEEP_MS);
    });

    await it('hands over a text in parts once it is complete, without a note', async () => {
      const modem = new FakeModem([sms('/s/6', { state: SmsState.RECEIVING, text: '' })]);
      let clock = Date.parse('2026-11-08T00:02:04Z');
      const session = new SmsSession(modem, 'follow', () => clock);
      const pending = session.nextBatch();
      await new Promise((resolve) => setTimeout(resolve, 10));
      modem.held = [];
      modem.arrive(sms('/s/6', { text: 'whole' }));
      expect(messagesOf((await pending) ?? [])[0].message.text).toBe('whole');
      clock += 2 * PARTIAL_KEEP_MS;
      const last = session.nextBatch();
      await new Promise((resolve) => setTimeout(resolve, 10));
      await session.close();
      expect(await last).toBe(null);
    });

    await it('ends with the reason when the modem goes away, and keeps what it handed over', async () => {
      const modem = new FakeModem([sms('/s/1')]);
      const session = await backendOf(modem).connect(SMS_ACCOUNT_ID, { mode: 'follow' });
      expect(messagesOf((await session.nextBatch()) ?? []).length).toBe(1);
      modem.vanish();
      expect(await session.nextBatch()).toBe(null);
      // Not deleted: the modem is gone, and the text comes again under the same id once it is back.
      expect(modem.removed.length).toBe(0);
      expect((session.outcome().error ?? '').length > 0).toBe(true);
      await session.close();
    });

    await it('ends a waiting follow when the modem goes away', async () => {
      const modem = new FakeModem();
      const session = await backendOf(modem).connect(SMS_ACCOUNT_ID, { mode: 'follow' });
      const waiting = session.nextBatch();
      modem.vanish();
      expect(await waiting).toBe(null);
      expect(session.outcome().error !== null).toBe(true);
      await session.close();
    });
  });

  await describe('sms accounts', async () => {
    await it('lists one account when a modem exists and none otherwise', async () => {
      const some = await backendOf(new FakeModem()).listAccounts();
      expect(some.map((a) => a.id)).toStrictEqual([SMS_ACCOUNT_ID]);
      expect((await backendOf(null).listAccounts()).length).toBe(0);
    });

    await it('keeps the account of a modem without a usable SIM, and its connect says why', async () => {
      const backend = unusableBackend();
      expect((await backend.listAccounts()).map((a) => a.id)).toStrictEqual([SMS_ACCOUNT_ID]);
      let error: unknown = null;
      await backend.connect(SMS_ACCOUNT_ID, { mode: 'follow' }).catch((err: unknown) => void (error = err));
      expect(error instanceof SmsTransientError).toBe(true);
      expect((error as Error).message).toBe(NO_SIM);
      // The daemon logs only a reason the backend vouches for; this one is Curlew's own text.
      expect((error as SmsTransientError).logReason).toBe(NO_SIM);
    });

    await it('hints a connect when the modem watcher sees a change, for the modem account only', async () => {
      const seen: AbortSignal[] = [];
      const backend = new SmsBackend(
        { settings: {}, env: {}, secretsDir: '/nonexistent' },
        async () => null,
        async (signal) => void seen.push(signal),
      );
      const stop = new AbortController();
      await backend.whenMayConnect(SMS_ACCOUNT_ID, stop.signal);
      expect(seen).toStrictEqual([stop.signal]);
      const other = await backend.whenMayConnect('other', stop.signal).catch((e: unknown) => e);
      expect(other instanceof Error).toBe(true);
      expect(seen.length).toBe(1);
    });

    await it('watches for a late modem only while it lists no account', async () => {
      let modem: ModemPort | null = null;
      let watches = 0;
      const backend = new SmsBackend(
        { settings: {}, env: {}, secretsDir: '/nonexistent' },
        async () => modem,
        async () => void watches++,
      );
      const stop = new AbortController();
      // Booted before ModemManager probed the modem (#629): no account yet, so it watches.
      await backend.whenAccountsMayChange(stop.signal);
      expect(watches).toBe(1);
      modem = new FakeModem();
      const done = await backend.whenAccountsMayChange(stop.signal).catch((e: unknown) => e);
      expect(done instanceof Error).toBe(true);
      expect(watches).toBe(1);
    });

    await it('names why a modem cannot carry texts', async () => {
      const reasons = [
        unusableReason(ModemState.FAILED, ModemFailedReason.SIM_MISSING),
        unusableReason(ModemState.FAILED, ModemFailedReason.SIM_ERROR),
        unusableReason(ModemState.FAILED, ModemFailedReason.UNKNOWN),
        unusableReason(ModemState.LOCKED, ModemFailedReason.NONE),
        unusableReason(ModemState.DISABLED, ModemFailedReason.NONE),
        unusableReason(ModemState.INITIALIZING, ModemFailedReason.NONE),
      ];
      expect(new Set(reasons).size).toBe(reasons.length);
    });

    await it('refuses another account id', async () => {
      let message = '';
      try {
        await backendOf(new FakeModem()).connect('other', { mode: 'catch-up' });
      } catch (err) {
        message = String(err);
      }
      expect(message.length > 0).toBe(true);
    });
  });

  await describe('sms sending', async () => {
    const permit: SendPermit = { account: SMS_ACCOUNT_ID, addresses: [ANNA_CANON] };
    const open = async (modem: FakeModem) => backendOf(modem).openSender(SMS_ACCOUNT_ID, permit);
    const failure = async (run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (err) {
        return String(err);
      }
      return '';
    };

    await it('sends one text to a granted number in canonical form', async () => {
      const modem = new FakeModem();
      const sender = await open(modem);
      const sent = await sender.send({ to: ANNA, text: 'on my way' });
      expect(modem.sent).toStrictEqual([{ number: ANNA_CANON, text: 'on my way' }]);
      expect(sent.chatRemoteId).toBe(ANNA_CANON);
      await sender.close();
      expect(modem.closed).toBe(true);
    });

    await it('refuses a number the permit does not name, without sending', async () => {
      const modem = new FakeModem();
      const sender = await open(modem);
      expect((await failure(() => sender.send({ to: '+49 000 0000002', text: 'x' }))).length > 0).toBe(true);
      expect(modem.sent.length).toBe(0);
    });

    await it('sends to a number the permit names in national form, as the address book has it', async () => {
      const modem = new FakeModem();
      modem.country = '+49';
      const sender = await backendOf(modem).openSender(SMS_ACCOUNT_ID, {
        account: SMS_ACCOUNT_ID,
        addresses: ['0155 5550101'],
      });
      const sent = await sender.send({ to: '01555550101', text: 'unterwegs' });
      expect(modem.sent).toStrictEqual([{ number: '+491555550101', text: 'unterwegs' }]);
      expect(sent.chatRemoteId).toBe('+491555550101');
      // A national number of another line is still not granted.
      expect((await failure(() => sender.send({ to: '0155 5550102', text: 'x' }))).length > 0).toBe(true);
    });

    await it('falls back to the locale region when the modem names no country', async () => {
      const modem = new FakeModem();
      const backend = new SmsBackend(
        { settings: {}, env: { LANG: 'de_DE.UTF-8' }, secretsDir: '/nonexistent' },
        async () => modem,
      );
      const sender = await backend.openSender(SMS_ACCOUNT_ID, {
        account: SMS_ACCOUNT_ID,
        addresses: ['0155 5550101'],
      });
      await sender.send({ to: '0155 5550101', text: 'x' });
      expect(modem.sent).toStrictEqual([{ number: '+491555550101', text: 'x' }]);
      // The modem's own country wins over the locale.
      modem.country = '+43';
      expect((await failure(() => sender.send({ to: '0155 5550101', text: 'y' }))).length > 0).toBe(false);
      expect(modem.sent[1]).toStrictEqual({ number: '+431555550101', text: 'y' });
    });

    await it('sends to a short code as it is, when the permit names it', async () => {
      const modem = new FakeModem();
      const sender = await backendOf(modem).openSender(SMS_ACCOUNT_ID, {
        account: SMS_ACCOUNT_ID,
        addresses: ['55555'],
      });
      const sent = await sender.send({ to: '55 555', text: 'STOP' });
      expect(modem.sent).toStrictEqual([{ number: '55555', text: 'STOP' }]);
      expect(sent.chatRemoteId).toBe('55555');
    });

    await it('marks a send the modem refused as one a later try may fix', async () => {
      const modem = new FakeModem();
      modem.failWith = new Error('the modem is busy');
      const sender = await backendOf(modem).openSender(SMS_ACCOUNT_ID, {
        account: SMS_ACCOUNT_ID,
        addresses: ['55555'],
      });
      const error = await sender.send({ to: '55555', text: 'STOP' }).catch((e: unknown) => e);
      expect(error instanceof SmsTransientError).toBe(true);
    });

    await it('never marks a send the modem did not answer as retryable', async () => {
      const modem = new FakeModem();
      modem.failWith = Object.assign(new Error('timed out'), { outcomeUnknown: true });
      const sender = await backendOf(modem).openSender(SMS_ACCOUNT_ID, {
        account: SMS_ACCOUNT_ID,
        addresses: ['55555'],
      });
      const error = await sender.send({ to: '55555', text: 'STOP' }).catch((e: unknown) => e);
      expect(error instanceof Error).toBe(true);
      expect(error instanceof SmsTransientError).toBe(false);
    });

    await it('takes the modem country for a national number the permit names in full', async () => {
      const modem = new FakeModem();
      modem.country = '+49';
      const sender = await backendOf(modem).openSender(SMS_ACCOUNT_ID, {
        account: SMS_ACCOUNT_ID,
        addresses: ['+49 30 1234567'],
      });
      await sender.send({ to: '030 1234567', text: 'hi' });
      expect(modem.sent).toStrictEqual([{ number: '+49301234567', text: 'hi' }]);
    });

    await it('refuses a national number, an empty text and a text over the cap', async () => {
      const modem = new FakeModem();
      const sender = await open(modem);
      expect((await failure(() => sender.send({ to: '0151 0000000', text: 'x' }))).length > 0).toBe(true);
      expect((await failure(() => sender.send({ to: ANNA, text: '  ' }))).length > 0).toBe(true);
      expect(
        (await failure(() => sender.send({ to: ANNA, text: 'a'.repeat(SMS_MAX_MESSAGE_CHARS + 1) }))).length >
          0,
      ).toBe(true);
      // Under the character cap, over the part cap: emoji are two UCS-2 units each.
      expect((await failure(() => sender.send({ to: ANNA, text: '🙂'.repeat(600) }))).length > 0).toBe(true);
      expect(modem.sent.length).toBe(0);
    });

    await it('is ready only when a modem opens, and says why not otherwise', async () => {
      let closed = false;
      const port = { close: async () => void (closed = true) } as unknown as ModemPort;
      await modemReady(async () => port);
      expect(closed).toBe(true);
      let reason = '';
      await modemReady(async () => null).catch((err: Error) => void (reason = err.message));
      expect(reason.length > 0).toBe(true);
      reason = '';
      await modemReady(async () => {
        throw new Error('no bus');
      }).catch((err: Error) => void (reason = err.message));
      expect(reason.length > 0).toBe(true);
      reason = '';
      await modemReady(async () => {
        throw new ModemUnusableError(NO_SIM);
      }).catch((err: Error) => void (reason = err.message));
      expect(reason).toBe(NO_SIM);
    });
  });
  await describe('sms delivery reports', async () => {
    const permit: SendPermit = { account: SMS_ACCOUNT_ID, addresses: [ANNA_CANON] };
    const report = (path: string, messageReference: number, deliveryState: number, number = ANNA) =>
      sms(path, { pduType: SmsPduType.STATUS_REPORT, text: '', number, messageReference, deliveryState });
    const deliveries = (events: DeliveryEvent[] | null) =>
      (events ?? []).flatMap((e) => (e.type === 'peer-delivery' ? [e] : []));

    await it('reads the delivery state ranges of 3GPP TS 23.040', async () => {
      expect([0x00, 0x01, 0x02].map(deliveryOutcome).join()).toBe('delivered,delivered,delivered');
      expect([0x20, 0x25].map(deliveryOutcome).join()).toBe('pending,pending');
      expect([0x40, 0x49, 0x60, 0x65].map(deliveryOutcome).join()).toBe('failed,failed,failed,failed');
      expect([0x100, 0x200].map(deliveryOutcome).join()).toBe('pending,pending');
    });

    await it('matches a report by number and reference, the newest send first', async () => {
      let now = 1_000;
      const table = memoryReferences(() => now);
      table.remember({ number: ANNA_CANON, reference: 7, id: 'out-a', chatRemoteId: ANNA_CANON, at: now });
      now += 1;
      table.remember({
        number: '+490000000002',
        reference: 7,
        id: 'out-b',
        chatRemoteId: '+490000000002',
        at: now,
      });
      expect(table.find(ANNA, 7)?.id).toBe('out-a');
      expect(table.find('+490000000002', 7)?.id).toBe('out-b');
      // An empty number in the report: the reference is all there is.
      expect(table.find('', 7)?.id).toBe('out-b');
      expect(table.find(ANNA, 8)).toBe(null);
      now += REFERENCE_TTL_MS;
      expect(table.find(ANNA, 7)).toBe(null);
    });

    await it('keeps no more references than TP-MR can tell apart', async () => {
      const table = memoryReferences(() => 5_000);
      for (let i = 0; i <= MAX_REFERENCES; i++) {
        table.remember({
          number: `+49000000${1000 + i}`,
          reference: i % 256,
          id: `out-${i}`,
          chatRemoteId: 'x',
          at: i,
        });
      }
      expect(table.find('+490000001000', 0)).toBe(null);
      expect(table.find(`+49000000${1000 + MAX_REFERENCES}`, MAX_REFERENCES % 256)?.id).toBe(
        `out-${MAX_REFERENCES}`,
      );
    });

    await it('keeps the table in a file another process can read, and survives a broken one', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-sms-refs-'));
      try {
        const entry = {
          number: ANNA_CANON,
          reference: 3,
          id: 'out-f',
          chatRemoteId: ANNA_CANON,
          at: Date.now(),
        };
        fileReferences(dir).remember(entry);
        expect(fileReferences(dir).find(ANNA, 3)?.id).toBe('out-f');
        fileReferences(dir).forget(entry);
        expect(fileReferences(dir).find(ANNA, 3)).toBe(null);
        expect(fileReferences(join(dir, 'missing')).find(ANNA, 3)).toBe(null);
        // A directory that cannot be written loses the reference, never the send.
        writeFileSync(join(dir, 'plain'), '');
        fileReferences(join(dir, 'plain', 'sub')).remember(entry);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('marks a sent text delivered when its report comes, and deletes the report', async () => {
      const modem = new FakeModem();
      modem.reference = 42;
      const backend = new SmsBackend(
        { settings: {}, env: {}, secretsDir: '/nonexistent' },
        async () => modem,
        undefined,
        memoryReferences(),
      );
      const sent = await (
        await backend.openSender(SMS_ACCOUNT_ID, permit)
      ).send({ to: ANNA, text: 'on my way' });
      modem.held = [report('r1', 42, 0x00), report('r2', 99, 0x00)];
      const session = await backend.connect(SMS_ACCOUNT_ID, { mode: 'catch-up' });
      const events = deliveries(await session.nextBatch());
      expect(events).toStrictEqual([
        { type: 'peer-delivery', chatRemoteId: ANNA_CANON, remoteIds: [sent.id], delivered: true },
      ]);
      await session.nextBatch();
      // The report on an unknown send is deleted too: it can never be matched.
      expect(modem.removed.sort().join()).toBe('r1,r2');
      await session.close();
    });

    await it('waits through "still trying" and marks the final failure', async () => {
      const modem = new FakeModem();
      modem.reference = 5;
      const backend = new SmsBackend(
        { settings: {}, env: {}, secretsDir: '/nonexistent' },
        async () => modem,
        undefined,
        memoryReferences(),
      );
      const sent = await (await backend.openSender(SMS_ACCOUNT_ID, permit)).send({ to: ANNA, text: 'x' });
      modem.held = [report('t1', 5, 0x21)];
      const first = await backend.connect(SMS_ACCOUNT_ID, { mode: 'catch-up' });
      expect(deliveries(await first.nextBatch()).length).toBe(0);
      await first.nextBatch();
      await first.close();
      expect(modem.removed.join()).toBe('t1');
      modem.held = [report('t2', 5, 0x41)];
      const second = await backend.connect(SMS_ACCOUNT_ID, { mode: 'catch-up' });
      expect(deliveries(await second.nextBatch())).toStrictEqual([
        { type: 'peer-delivery', chatRemoteId: ANNA_CANON, remoteIds: [sent.id], delivered: false },
      ]);
      await second.close();
    });

    await it('remembers nothing for a modem that gives no reference', async () => {
      const modem = new FakeModem();
      const table = memoryReferences();
      const backend = new SmsBackend(
        { settings: {}, env: {}, secretsDir: '/nonexistent' },
        async () => modem,
        undefined,
        table,
      );
      await (await backend.openSender(SMS_ACCOUNT_ID, permit)).send({ to: ANNA, text: 'x' });
      expect(table.find(ANNA, 0)).toBe(null);
    });
  });
};
