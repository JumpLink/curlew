import { describe, expect, it } from '@gjsify/unit';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { SendPermit } from '@curlew/protocol';
import { isSendBackend } from '@curlew/protocol';
import {
  checkRequest,
  decryptAttachment,
  encryptAttachment,
  EnvelopeType,
  padAttachment,
  paddedSize,
  parseAttachmentHandle,
  sendRefusal,
  SIGNAL_MANIFEST,
  SIGNAL_MAX_MESSAGE_BYTES,
} from '@curlew/signal';
import {
  chatConversationId,
  getConversation,
  rebuildConversations,
  receiveDeliveries,
  takeReceiveLease,
} from '@curlew/store';
import { openIndex } from '../../../src/core/actions/index.ts';
import {
  ACCOUNT,
  Contact,
  GRANTED,
  GRANTED_SELF,
  introduceTo,
  reasonOf,
  refused,
  req,
  send,
  threw,
  withRig,
} from './send-world.ts';
import { ALICE_ACI, CAROL_ACI, directEnvelope, OWN_ACI } from './world.ts';

/**
 * The Signal send path to ONE person, without Signal's servers: the grant, the per-permit gate,
 * the multi-device fan-out, the sync transcript that puts the message on the phone, the
 * device-list corrections (409/410), the safety-number refusal, the byte limit and the receive
 * lease that keeps a send and the daemon off the same ratchet.
 *
 * The world it runs in — the linked account, the two endpoints, the contacts and their devices —
 * is `send-world.ts`, shared with `group-send.test.ts`. Nothing there is scripted: every copy
 * curlew PUTs is DECRYPTED by the device it was addressed to, so "the message arrived" means the
 * recipient could actually read it.
 *
 * All identities, accounts and messages are synthetic; nothing reads the real Signal session.
 */

export default async () => {
  await describe('Signal sending', async () => {
    await it('is a send backend whose handle talks to nobody until it sends', async () => {
      await withRig(GRANTED, async (rig) => {
        expect(isSendBackend(rig.backend)).toBe(true);
        // The ratchet lives in the file the daemon has open, so the app has to serialise a send.
        expect(SIGNAL_MANIFEST.sendSharesReceiveState).toBe(true);

        const permit: SendPermit = { account: rig.accountId, addresses: [ALICE_ACI] };
        const sender = await rig.backend.openSender(rig.accountId, permit);
        // Signal's body is plain text, and this path sends nothing but a body.
        expect(sender.features.markdown).toBe(false);
        expect(sender.sendImage === undefined).toBe(true);
        await sender.close();

        expect(rig.server.requests.length).toBe(0);
        // The gate is the permit plus this account's own ACI — where the transcript goes.
        expect(rig.server.opened.length).toBe(1);
        expect(rig.server.opened[0].join()).toBe([ALICE_ACI, OWN_ACI].join());
      });
    });

    await it('keeps the receive session unable to reach a send endpoint', async () => {
      await withRig(GRANTED, async (rig) => {
        // The phase gate has no send endpoint at all, whatever the grants say.
        expect(threw(() => checkRequest('sync', req('GET', `/v2/keys/${ALICE_ACI}/*`)))).toBe(true);
        expect(threw(() => checkRequest('sync', req('PUT', `/v1/messages/${ALICE_ACI}`)))).toBe(true);

        // The per-permit gate allows exactly two paths, and only for the ids the permit names.
        const permitted = [ALICE_ACI, OWN_ACI];
        expect(sendRefusal(req('GET', `/v2/keys/${ALICE_ACI}/*`), permitted)).toBe(null);
        expect(sendRefusal(req('GET', `/v2/keys/${ALICE_ACI}/4`), permitted)).toBe(null);
        expect(sendRefusal(req('PUT', `/v1/messages/${ALICE_ACI}?story=false`), permitted)).toBe(null);
        expect(sendRefusal(req('PUT', `/v1/messages/${OWN_ACI}?story=false`), permitted)).toBe(null);

        // Somebody no grant names is refused — without the refusal repeating their ACI.
        for (const request of [
          req('GET', `/v2/keys/${CAROL_ACI}/*`),
          req('PUT', `/v1/messages/${CAROL_ACI}`),
        ]) {
          const reason = sendRefusal(request, permitted);
          expect(reason !== null).toBe(true);
          expect(reason?.includes(CAROL_ACI)).toBe(false);
        }
        // Nothing else becomes reachable with a permit in hand — not even the link endpoints.
        for (const request of [
          req('PUT', '/v1/devices/link'),
          req('PUT', '/v2/keys?identity=aci'),
          req('POST', `/v1/messages/${ALICE_ACI}`),
          req('GET', `/v1/profile/${ALICE_ACI}`),
          req('DELETE', `/v1/messages/${ALICE_ACI}`),
        ]) {
          expect(sendRefusal(request, permitted) !== null).toBe(true);
        }

        // And the receive session itself has no send handle and was handed no send channel.
        const session = await rig.backend.connect(rig.accountId, { mode: 'catch-up' });
        expect('send' in session).toBe(false);
        expect('sendText' in session).toBe(false);
        expect('fetch' in session).toBe(false);
        await session.close();
        expect(rig.server.opened.length).toBe(0);
        expect(rig.server.requests.length).toBe(0);
      });
    });

    await it('refuses without a signal.send grant, before anything is opened', async () => {
      // No rule and no daemon to ask: refused. (A grant of another backend's send is now a rule for
      // the pair — ADR 0009 rules are per account, and an account belongs to one backend.)
      for (const config of [{ grants: [] }]) {
        await withRig(config, async (rig) => {
          expect(await refused(send(rig, ALICE_ACI, 'Hallo'))).toBe(true);
          expect(rig.server.opened.length).toBe(0);
          expect(rig.server.requests.length).toBe(0);
        });
      }
    });

    await it('refuses an address the grant does not name, a group, a number and a PNI', async () => {
      await withRig(GRANTED, async (rig) => {
        expect(await refused(send(rig, CAROL_ACI, 'Hallo'))).toBe(true);
        expect(rig.server.opened.length).toBe(0);

        const permit: SendPermit = { account: rig.accountId, addresses: [ALICE_ACI] };
        const sender = await rig.backend.openSender(rig.accountId, permit);
        try {
          const refusals = [
            { to: CAROL_ACI, says: 'not granted' },
            // A group is sent into only through a grant that names that exact group (ADR 0024),
            // and this permit names one person.
            { to: 'group:AAAAAAAAAAAAAAAAAAAAAA==', says: 'is not granted' },
            // A number would have to be resolved through CDSI, and no grant could name it.
            { to: '+4915112345678', says: 'not a Signal account id' },
            { to: `PNI:${ALICE_ACI}`, says: 'not a Signal account id' },
          ];
          for (const { to, says } of refusals) {
            expect((await reasonOf(sender.send({ to, text: 'Hallo' }))).includes(says)).toBe(true);
          }
        } finally {
          await sender.close();
        }
        expect(rig.server.requests.length).toBe(0);
      });
    });

    await it('fans out to every device, syncs the transcript, logs and indexes the message', async () => {
      await withRig(GRANTED, async (rig) => {
        const out = await send(rig, ALICE_ACI, 'Hallo Alice');
        expect(out.backend).toBe('signal');
        expect(out.target).toBe(`${ACCOUNT}/${ALICE_ACI}`);
        expect(out.chatJid).toBe(ALICE_ACI);
        expect(out.sendWarning === undefined).toBe(true);

        // The id is the author plus the sent timestamp — exactly what the transcript comes back as.
        const ts = Number(out.originId.split(':')[1]);
        expect(out.originId).toBe(`${OWN_ACI}:${ts}`);
        expect(Date.parse(out.sentAt)).toBe(ts);

        // The recipient is served BEFORE the own devices: a transcript on the phone for a message
        // the recipient never got would show the user something that does not exist.
        expect(rig.server.requests.map((r) => `${r.verb} ${r.path}`).join(', ')).toBe(
          [
            `GET /v2/keys/${ALICE_ACI}/*`,
            `PUT /v1/messages/${ALICE_ACI}`,
            `GET /v2/keys/${OWN_ACI}/*`,
            `PUT /v1/messages/${OWN_ACI}`,
          ].join(', '),
        );

        // Both of Alice's devices and both OTHER own devices, each under its own registration id —
        // and not curlew itself, which is listed on the server like any other device.
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.4,self.1,self.3');
        expect(rig.server.delivered.map((d) => d.registrationId).join()).toBe('101,104,21,103');
        expect(rig.server.delivered.every((d) => d.type === EnvelopeType.PREKEY_MESSAGE)).toBe(true);

        for (const copy of rig.server.delivered.slice(0, 2)) {
          expect(copy.content.dataMessage?.body).toBe('Hallo Alice');
          expect(copy.content.dataMessage?.timestamp).toBe(ts);
          expect(copy.content.syncMessage).toBe(null);
        }
        // The own devices get a transcript, never a message this account sent to itself.
        for (const copy of rig.server.delivered.slice(2)) {
          expect(copy.content.dataMessage).toBe(null);
          const sent = copy.content.syncMessage?.sent;
          expect(sent?.destinationServiceId).toBe(ALICE_ACI);
          expect(sent?.timestamp).toBe(ts);
          expect(sent?.message?.body).toBe('Hallo Alice');
        }

        const lines = readFileSync(join(rig.dir, 'writes.log'), 'utf8').trim().split('\n');
        expect(lines.length).toBe(1);
        const line = JSON.parse(lines[0]);
        expect(line.capability).toBe('signal.send');
        expect(line.target).toBe(`${ACCOUNT}/${ALICE_ACI}`);
        expect(line.id).toBe(out.originId);
        // The write log records that something was sent, never the text of it.
        expect(line.text === undefined).toBe(true);

        const db = openIndex(rig.dbPath);
        try {
          const view = getConversation(db, chatConversationId('signal', ACCOUNT, ALICE_ACI), {
            includeBodies: true,
          });
          expect(view?.messages.length).toBe(1);
          expect(view?.messages[0].fromSelf).toBe(true);
          expect(view?.messages[0].bodyText).toBe('Hallo Alice');
        } finally {
          db.close();
        }

        // A second send proves the lease was given back — and needs no keys, because the sessions
        // from the first one are still good. libsignal keeps sending pre-key messages until the
        // peer answers, so the type does not change here.
        await send(rig, ALICE_ACI, 'Noch etwas');
        expect(rig.server.requests.length).toBe(6);
        expect(rig.server.requests.slice(4).every((r) => r.verb === 'PUT')).toBe(true);
        expect(rig.server.delivered.length).toBe(8);
      });
    });

    await it('quotes the message it answers, in the copies and in the transcript', async () => {
      await withRig(GRANTED, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        expect(sender.features.replies).toBe(true);
        try {
          await sender.send({
            to: ALICE_ACI,
            text: 'Antwort',
            replyTo: { remoteId: `${ALICE_ACI.toUpperCase()}:1700000000123` },
          });
        } finally {
          await sender.close();
        }
        expect(rig.server.delivered.length).toBe(4);
        const quotes = [
          ...rig.server.delivered.slice(0, 2).map((copy) => copy.content.dataMessage?.quote),
          ...rig.server.delivered.slice(2).map((copy) => copy.content.syncMessage?.sent?.message?.quote),
        ];
        for (const quote of quotes) {
          expect(quote?.id).toBe(1700000000123);
          expect(quote?.authorAci).toBe(ALICE_ACI);
        }
      });
    });

    await it('reacts in the copies and in the transcript, and names the emoji it takes back', async () => {
      await withRig(GRANTED, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        expect(sender.features.reactions).toBe(true);
        const target = { remoteId: `${ALICE_ACI.toUpperCase()}:1700000000123` };
        try {
          await sender.react?.({ to: ALICE_ACI, target, emoji: '👍' });
          const first = rig.server.delivered.length;
          expect(first).toBe(4);
          const reactions = [
            ...rig.server.delivered.slice(0, 2).map((copy) => copy.content.dataMessage),
            ...rig.server.delivered.slice(2).map((copy) => copy.content.syncMessage?.sent?.message),
          ].map((data) => data?.reaction);
          for (const reaction of reactions) {
            expect(reaction?.emoji).toBe('👍');
            expect(reaction?.remove).toBe(false);
            expect(reaction?.targetAuthorAci).toBe(ALICE_ACI);
            expect(reaction?.targetSentTimestamp).toBe(1700000000123);
          }
          // A reaction is no text message: it carries no body.
          expect(rig.server.delivered[0].content.dataMessage?.body ?? null).toBe(null);

          await sender.react?.({ to: ALICE_ACI, target, emoji: null, previous: '👍' });
          const removal = rig.server.delivered[first].content.dataMessage?.reaction;
          expect(removal?.emoji).toBe('👍');
          expect(removal?.remove).toBe(true);

          // Signal drops a removal that does not name the emoji, so curlew refuses to send one.
          const before = rig.server.delivered.length;
          expect(
            (
              await reasonOf(sender.react?.({ to: ALICE_ACI, target, emoji: null }) as Promise<unknown>)
            ).includes('needs the emoji'),
          ).toBe(true);
          expect(rig.server.delivered.length).toBe(before);
        } finally {
          await sender.close();
        }
      });
    });

    await it('syncs the read position as a SyncMessage.Read to the own devices only', async () => {
      await withRig(GRANTED, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        expect(sender.features.readSync).toBe(true);
        try {
          await sender.readSync?.({
            to: ALICE_ACI,
            target: { remoteId: `${ALICE_ACI.toUpperCase()}:1700000000123`, fromSelf: false },
            sentAt: '2026-09-01T10:00:00Z',
          });
          // Only the account's other devices: nothing for Alice, no data message.
          expect(rig.server.delivered.length).toBe(2);
          for (const copy of rig.server.delivered) {
            expect(copy.content.dataMessage ?? null).toBe(null);
            const read = copy.content.syncMessage?.read ?? [];
            expect(read.length).toBe(1);
            expect(read[0].senderAci).toBe(ALICE_ACI);
            expect(read[0].timestamp).toBe(1700000000123);
          }
        } finally {
          await sender.close();
        }
      });
    });

    await it('edits and deletes with an EditMessage and a Delete, own messages only', async () => {
      await withRig(GRANTED, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        expect(sender.features.edits).toBe(true);
        expect(sender.features.deletes).toBe(true);
        const mine = { remoteId: `${OWN_ACI}:1700000000456`, fromSelf: true };
        try {
          await sender.edit?.({ to: ALICE_ACI, target: mine, text: 'Fixed' });
          const edited = rig.server.delivered;
          expect(edited.length).toBe(4);
          const edits = [
            ...edited.slice(0, 2).map((copy) => copy.content.editMessage),
            ...edited.slice(2).map((copy) => copy.content.syncMessage?.sent?.editMessage),
          ];
          for (const edit of edits) {
            expect(edit?.targetSentTimestamp).toBe(1700000000456);
            expect(edit?.dataMessage?.body).toBe('Fixed');
            expect((edit?.dataMessage?.timestamp ?? 0) > 1700000000456).toBe(true);
          }
          // An edit is no new message: nothing goes out as a plain data message.
          expect(edited[0].content.dataMessage ?? null).toBe(null);

          await sender.delete?.({ to: ALICE_ACI, target: mine });
          const deleted = rig.server.delivered.slice(4);
          expect(deleted.length).toBe(4);
          const datas = [
            ...deleted.slice(0, 2).map((copy) => copy.content.dataMessage),
            ...deleted.slice(2).map((copy) => copy.content.syncMessage?.sent?.message),
          ];
          for (const data of datas) {
            expect(data?.deleteTarget).toBe(1700000000456);
            expect(data?.body ?? null).toBe(null);
          }

          // The local echo of a send is the only row such a message has (Signal never returns it to
          // the device that sent it), so an edit and a delete must work through that id too.
          const echoed = { remoteId: `local:${OWN_ACI}:1700000000456`, fromSelf: true };
          const afterDelete = rig.server.delivered.length;
          await sender.edit?.({ to: ALICE_ACI, target: echoed, text: 'Fixed again' });
          const echoEdit = rig.server.delivered[afterDelete]?.content.editMessage;
          expect(echoEdit?.targetSentTimestamp).toBe(1700000000456);
          expect(echoEdit?.dataMessage?.body).toBe('Fixed again');
          await sender.delete?.({ to: ALICE_ACI, target: echoed });
          expect(rig.server.delivered[afterDelete + 4]?.content.dataMessage?.deleteTarget).toBe(
            1700000000456,
          );

          // Someone else's message, an id without a Signal id and an overlong text change nothing.
          const before = rig.server.delivered.length;
          const theirs = { remoteId: `${ALICE_ACI}:1700000000123`, fromSelf: false };
          const claimed = { remoteId: `${ALICE_ACI}:1700000000123`, fromSelf: true };
          for (const attempt of [
            sender.edit?.({ to: ALICE_ACI, target: theirs, text: 'x' }),
            sender.delete?.({ to: ALICE_ACI, target: theirs }),
            sender.edit?.({ to: ALICE_ACI, target: claimed, text: 'x' }),
            sender.delete?.({ to: ALICE_ACI, target: claimed }),
            sender.edit?.({ to: ALICE_ACI, target: { remoteId: '12345', fromSelf: true }, text: 'x' }),
            sender.edit?.({ to: ALICE_ACI, target: mine, text: 'x'.repeat(2049) }),
            sender.delete?.({ to: 'group:abcdef', target: mine }),
          ]) {
            expect((await reasonOf(attempt as Promise<unknown>)).length > 0).toBe(true);
          }
          expect(rig.server.delivered.length).toBe(before);
        } finally {
          await sender.close();
        }
      });
    });

    await it('refuses a reply to something without a Signal id, sending nothing', async () => {
      await withRig(GRANTED, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        try {
          for (const remoteId of [
            '12345',
            'not-an-aci:1700000000123',
            `${ALICE_ACI}:abc`,
            `PNI:${ALICE_ACI}:1`,
          ]) {
            expect(
              await refused(sender.send({ to: ALICE_ACI, text: 'Antwort', replyTo: { remoteId } })),
            ).toBe(true);
          }
        } finally {
          await sender.close();
        }
        expect(rig.server.delivered.length).toBe(0);
      });
    });

    await it('refuses a message over the byte limit instead of splitting it', async () => {
      await withRig(GRANTED, async (rig) => {
        // Measured in bytes, not characters: two bytes per 'ä' is one byte over the limit.
        const long = 'ä'.repeat(SIGNAL_MAX_MESSAGE_BYTES / 2 + 1);
        expect((await reasonOf(send(rig, ALICE_ACI, long))).includes('at most')).toBe(true);
        expect(rig.server.requests.length).toBe(0);
      });

      await withRig(GRANTED, async (rig) => {
        await send(rig, ALICE_ACI, 'x'.repeat(SIGNAL_MAX_MESSAGE_BYTES));
        expect(rig.server.delivered.length).toBe(4);
      });
    });

    await it('uploads a file encrypted and sends its pointer to every device', async () => {
      await withRig(GRANTED, async (rig) => {
        const bytes = new Uint8Array(1000).map((_v, i) => i % 251);
        const path = join(rig.dir, 'bild.png');
        writeFileSync(path, bytes);
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        expect(sender.features.attachments).toBe(true);
        await sender.send({ to: ALICE_ACI, text: 'Foto', attachments: [{ path }] });
        await sender.close();

        expect(rig.server.uploads.length).toBe(1);
        const upload = rig.server.uploads[0];
        expect(upload.cdn).toBe(3);
        expect(rig.server.requests.some((r) => r.path === '/v4/attachments/form/upload')).toBe(true);
        // What the CDN holds is ciphertext: padded to a size bucket, never the plaintext.
        expect(upload.data.length > bytes.length).toBe(true);

        expect(rig.server.delivered.length).toBe(4);
        const alice = rig.server.delivered.find((d) => d.to === 'alice.1')!;
        const message = alice.content.dataMessage!;
        expect(message.body).toBe('Foto');
        expect(message.attachments?.length).toBe(1);
        const pointer = message.attachments![0];
        expect(pointer.contentType).toBe('image/png');
        expect(pointer.fileName).toBe('bild.png');
        expect(pointer.cdnKey).toBe('synthetic-cdn-key');
        expect(pointer.cdnNumber).toBe(3);
        expect(pointer.size).toBe(1000);
        // The recipient's half: key, digest and size from the pointer open what was uploaded.
        const plain = decryptAttachment(upload.data, pointer.key!, {
          size: pointer.size,
          digest: pointer.digest,
        });
        expect(Array.from(plain)).toStrictEqual(Array.from(bytes));

        // The transcript on the account's other devices carries the same pointer.
        const own = rig.server.delivered.find((d) => d.to === 'self.1')!;
        expect(own.content.syncMessage?.sent?.message?.attachments?.[0].cdnKey).toBe('synthetic-cdn-key');
      });
    });

    await it('hands back the sent file for the local echo, with a handle that can fetch it', async () => {
      await withRig(GRANTED, async (rig) => {
        const path = join(rig.dir, 'bild.png');
        writeFileSync(path, new Uint8Array(500).fill(3));
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        const sent = await sender.send({ to: ALICE_ACI, text: 'Foto', attachments: [{ path }] });
        await sender.close();
        expect(sent.echoAttachments?.length).toBe(1);
        const echo = sent.echoAttachments![0];
        expect(echo.filename).toBe('bild.png');
        expect(echo.kind).toBe('image');
        const handle = parseAttachmentHandle(echo.handle);
        expect(handle?.cdnKey).toBe('synthetic-cdn-key');
        expect(handle?.key !== undefined && handle.key !== '').toBe(true);
      });
    });

    await it('sends dimensions and the voice flag, and echoes them', async () => {
      await withRig(GRANTED, async (rig) => {
        const png = join(rig.dir, 'maße.png');
        const ihdr = new Uint8Array(33);
        ihdr.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 0);
        ihdr.set([0, 0, 1, 0x40, 0, 0, 0, 0xf0], 16);
        writeFileSync(png, ihdr);
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        const sent = await sender.send({ to: ALICE_ACI, text: 'Foto', attachments: [{ path: png }] });
        await sender.close();
        const echo = sent.echoAttachments![0]!;
        expect(echo.width).toBe(320);
        expect(echo.height).toBe(240);
        expect(echo.kind).toBe('image');
      });
    });

    await it('refuses a file that cannot be read before anything leaves', async () => {
      await withRig(GRANTED, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [ALICE_ACI],
        });
        expect(
          await refused(
            sender.send({ to: ALICE_ACI, text: 'x', attachments: [{ path: join(rig.dir, 'nope.png') }] }),
          ),
        ).toBe(true);
        await sender.close();
        expect(rig.server.requests.length).toBe(0);
        expect(rig.server.uploads.length).toBe(0);
      });
    });

    await it('lets only the upload form request through for a file', async () => {
      const permitted = [ALICE_ACI, OWN_ACI];
      expect(sendRefusal(req('GET', '/v4/attachments/form/upload?uploadLength=1024'), permitted)).toBe(null);
      expect(threw(() => checkRequest('sync', req('GET', '/v4/attachments/form/upload')))).toBe(true);
      for (const request of [
        req('PUT', '/v4/attachments/form/upload'),
        req('POST', '/v4/attachments/form/upload'),
        req('GET', '/v4/attachments/form/upload/other'),
      ]) {
        expect(sendRefusal(request, permitted) !== null).toBe(true);
      }
    });

    await it('pads to a size bucket and round-trips through the receive code', async () => {
      const plain = new Uint8Array(700).fill(7);
      const padded = padAttachment(plain);
      expect(padded.length).toBe(paddedSize(700));
      expect(padded.length >= 700).toBe(true);
      const key = new Uint8Array(64).map((_v, i) => i);
      const { data, digest } = encryptAttachment(padded, key);
      expect(Array.from(decryptAttachment(data, key, { size: 700, digest }))).toStrictEqual(
        Array.from(plain),
      );
    });

    await it('sends a note to self as the transcript alone', async () => {
      await withRig(GRANTED_SELF, async (rig) => {
        const out = await send(rig, OWN_ACI, 'Notiz an mich');
        expect(out.chatJid).toBe(OWN_ACI);
        expect(rig.server.requests.map((r) => r.verb).join()).toBe('GET,PUT');
        expect(rig.server.requests.every((r) => r.path.includes(OWN_ACI))).toBe(true);
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('self.1,self.3');
        for (const copy of rig.server.delivered) {
          // A `DataMessage` to oneself would come back as a message FROM this device.
          expect(copy.content.dataMessage).toBe(null);
          expect(copy.content.syncMessage?.sent?.destinationServiceId).toBe(OWN_ACI);
          expect(copy.content.syncMessage?.sent?.message?.body).toBe('Notiz an mich');
        }
      });

      // With no other device there is nowhere for the note to live, so it is refused rather than
      // dropped into a 200 that stored nothing.
      await withRig(GRANTED_SELF, async (rig) => {
        rig.own.devices.delete(1);
        rig.own.devices.delete(3);
        expect((await reasonOf(send(rig, OWN_ACI, 'Notiz'))).includes('other devices')).toBe(true);
        expect(rig.server.requests.map((r) => r.verb).join()).toBe('GET');
        expect(rig.server.delivered.length).toBe(0);
      });
    });

    await it('edits and deletes a note to self as a transcript alone', async () => {
      await withRig(GRANTED_SELF, async (rig) => {
        const sender = await rig.backend.openSender(rig.accountId, {
          account: rig.accountId,
          addresses: [OWN_ACI],
        });
        const mine = { remoteId: `${OWN_ACI}:1700000000456`, fromSelf: true };
        try {
          await sender.edit?.({ to: OWN_ACI, target: mine, text: 'Fixed' });
          const edited = rig.server.delivered;
          expect(edited.length).toBe(2);
          for (const copy of edited) {
            // Nothing goes out as a message to oneself: it would come back as one from this device.
            expect(copy.content.dataMessage ?? null).toBe(null);
            expect(copy.content.editMessage ?? null).toBe(null);
            const edit = copy.content.syncMessage?.sent?.editMessage;
            expect(edit?.targetSentTimestamp).toBe(1700000000456);
            expect(edit?.dataMessage?.body).toBe('Fixed');
            expect(copy.content.syncMessage?.sent?.destinationServiceId).toBe(OWN_ACI);
          }
          await sender.delete?.({ to: OWN_ACI, target: mine });
          for (const copy of rig.server.delivered.slice(2)) {
            expect(copy.content.dataMessage ?? null).toBe(null);
            expect(copy.content.syncMessage?.sent?.message?.deleteTarget).toBe(1700000000456);
          }
        } finally {
          await sender.close();
        }
      });
    });

    await it('corrects the device list on 409 and 410, and gives up on a server that never agrees', async () => {
      // 409: a device was linked since the last message, so curlew's session list is short one.
      await withRig(GRANTED, async (rig) => {
        await send(rig, ALICE_ACI, 'Erste');
        rig.server.reset();
        rig.alice.add(2, 102);

        await send(rig, ALICE_ACI, 'Zweite');
        // The first PUT is addressed from the known sessions; only the 409 costs a key request.
        expect(rig.server.requests.map((r) => r.verb).join()).toBe('PUT,GET,PUT,PUT');
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.2,alice.4,self.1,self.3');
      });

      // 410: the recipient replaced a session, which no client can see coming.
      await withRig(GRANTED, async (rig) => {
        await send(rig, ALICE_ACI, 'Erste');
        rig.server.reset();
        rig.server.stale.set(ALICE_ACI, [1]);

        await send(rig, ALICE_ACI, 'Zweite');
        expect(rig.server.requests.map((r) => r.verb).join()).toBe('PUT,GET,PUT,PUT');
        // The stale session was thrown away and started again; device 4 kept the one it had.
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.4,self.1,self.3');
      });

      // A server that answers every attempt with a mismatch is not retried forever.
      await withRig(GRANTED, async (rig) => {
        rig.server.alwaysMismatch = true;
        const reason = await reasonOf(send(rig, ALICE_ACI, 'Hallo'));
        expect(reason.includes('kept disagreeing')).toBe(true);
        // Four PUTs: the first attempt plus three corrections, each after a fresh device list.
        expect(rig.server.requests.filter((r) => r.verb === 'PUT').length).toBe(4);
        expect(rig.server.requests.filter((r) => r.verb === 'GET').length).toBe(4);
        expect(rig.server.delivered.length).toBe(0);
      });
    });

    await it('refuses a changed safety number, and sends once it is accepted', async () => {
      await withRig(GRANTED, async (rig) => {
        await send(rig, ALICE_ACI, 'Erste');
        rig.server.reset();

        // Alice reinstalled: a new identity key, one device, and the old sessions are stale.
        rig.server.add(new Contact(ALICE_ACI)).add(1, 101);
        rig.server.stale.set(ALICE_ACI, [1, 4]);
        const reason = await reasonOf(send(rig, ALICE_ACI, 'Zweite'));
        expect(reason.includes('safety number')).toBe(true);
        expect(reason.includes(ALICE_ACI)).toBe(true);
        expect(rig.server.delivered.length).toBe(0);

        // The new key was stored before the refusal, so sending again IS the acknowledgement.
        rig.server.reset();
        await send(rig, ALICE_ACI, 'Zweite');
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,self.1,self.3');
      });
    });

    await it('reports the missing transcript as a warning, not as a failed send', async () => {
      await withRig(GRANTED, async (rig) => {
        rig.server.putStatus.set(OWN_ACI, 500);
        const out = await send(rig, ALICE_ACI, 'Hallo Alice');
        // The recipient has it. Failing the call would get it sent twice on the retry, so the
        // delivery stands and the gap is named in the answer.
        expect(out.sendWarning?.includes('will not appear on the phone')).toBe(true);
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.4');
        expect(rig.server.requests.filter((r) => r.verb === 'PUT').length).toBe(2);
      });
    });

    await it('replaces the local echo when the transcript comes back from another device', async () => {
      await withRig(GRANTED, async (rig) => {
        const out = await send(rig, ALICE_ACI, 'Hallo Alice');
        expect(out.messageId !== null).toBe(true);
        const ts = Number(out.originId.split(':')[1]);

        // Signal does not echo a transcript back to the device that sent it, so this is the phone
        // relaying it — a linked device sending the same message is the case this guards.
        rig.inbox.push(
          await directEnvelope(
            rig.phone.device,
            {
              sent: {
                destinationServiceId: ALICE_ACI,
                timestamp: ts,
                message: { body: 'Hallo Alice', timestamp: ts },
              },
            },
            ts,
          ),
        );
        const db = openIndex(rig.dbPath);
        try {
          const result = await receiveDeliveries(db, rig.backend);
          expect(result.errors).toBe(0);
          rebuildConversations(db);
          const view = getConversation(db, chatConversationId('signal', ACCOUNT, ALICE_ACI), {
            includeBodies: true,
          });
          // One message, not the echo plus the received copy.
          expect(view?.messages.length).toBe(1);
          expect(view?.messages[0].ref.remoteId).toBe(out.originId);
          expect(view?.messages[0].fromSelf).toBe(true);
          expect(view?.messages[0].bodyText).toBe('Hallo Alice');
        } finally {
          db.close();
        }
      });
    });

    await it('refuses to send while the daemon is receiving this account', async () => {
      await withRig(GRANTED, async (rig) => {
        // The ratchet lives in one file with no lock, and a broken session is not fixed by
        // retrying — so a send next to a receive is refused rather than risked.
        const db = openIndex(rig.dbPath);
        try {
          takeReceiveLease(db, 'signal', ACCOUNT, 'daemon-4242', new Date());
        } finally {
          db.close();
        }

        const reason = await reasonOf(send(rig, ALICE_ACI, 'Hallo'));
        expect(reason.includes('daemon-4242')).toBe(true);
        expect(reason.includes('curlew daemon stop')).toBe(true);
        // Refused before the handle exists, so it costs no connection and no ratchet step.
        expect(rig.server.opened.length).toBe(0);
        expect(rig.server.requests.length).toBe(0);
      });
    });

    await it('sends on the session the daemon is receiving on, through the same gate', async () => {
      await withRig(GRANTED, async (rig) => {
        // Decrypted on this store before the send, so the send below ratchets on state the
        // receiver has moved — the case the fence in `receiver.exclusive` exists for.
        const ts = 1_767_300_000_000;
        await introduceTo(rig, rig.phone.device);
        rig.inbox.push(
          await directEnvelope(
            rig.phone.device,
            {
              sent: {
                destinationServiceId: CAROL_ACI,
                timestamp: ts,
                message: { body: 'vorher', timestamp: ts },
              },
            },
            ts,
          ),
        );
        const session = await rig.backend.connect(rig.accountId, { mode: 'follow' });
        expect(((await session.nextBatch()) ?? []).length > 0).toBe(true);

        const sender = await session.openSender!({ account: rig.accountId, addresses: [ALICE_ACI] });
        // The same gate as a connection of its own: the permit plus this account's own ACI.
        expect(rig.server.opened.length).toBe(1);
        expect(rig.server.opened[0].join()).toBe([ALICE_ACI, OWN_ACI].join());

        const sent = await sender.send({ to: ALICE_ACI, text: 'Hallo Alice' });
        expect(sent.target).toBe(ALICE_ACI);
        // The same fan-out, because it is the same sender on the same store — every device of
        // Alice's and of this account's own, minus curlew itself.
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.4,self.1,self.3');

        // The sender closed its send channel and nothing else: the connection, the journal and
        // the session file belong to the receiver and outlive every sender.
        await sender.close();
        expect(rig.server.opened.length).toBe(1);
        expect(session.outcome().error).toBe(null);
        const pending = session.nextBatch();
        await session.close();
        expect(await pending).toBe(null);
      });
    });

    await it('rewinds a ratchet step the server did not take, on the shared store', async () => {
      await withRig(GRANTED, async (rig) => {
        const session = await rig.backend.connect(rig.accountId, { mode: 'follow' });
        const sender = await session.openSender!({ account: rig.accountId, addresses: [ALICE_ACI] });
        const keysOfAlice = () =>
          rig.server.requests.filter((r) => r.verb === 'GET' && r.path === `/v2/keys/${ALICE_ACI}/*`).length;

        // The server does not take the first attempt. The ratchet step it cost must not stay on
        // the store the receiver decrypts with: `discard()` clears the dirty marks but keeps the
        // advanced session in memory, so the store is rewound from the file instead.
        rig.server.putStatus.set(ALICE_ACI, 500);
        expect(await reasonOf(sender.send({ to: ALICE_ACI, text: 'Hallo Alice' }))).toMatch(
          /refused the message.*nothing was sent/,
        );
        expect(rig.server.delivered.length).toBe(0);

        // Rewound: the session that attempt established is gone with it, so the retry asks for
        // Alice's pre-keys again instead of ratcheting on from a step she never saw.
        rig.server.reset();
        await sender.send({ to: ALICE_ACI, text: 'Hallo Alice' });
        expect(keysOfAlice()).toBe(1);
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.4,self.1,self.3');

        // And a send the server DID take flushed its state, so it survives the fence: the next
        // one reuses the session and fetches nothing. Which is what makes the fetch above a
        // measurement of the rewind rather than of a path that always re-fetches.
        rig.server.reset();
        await sender.send({ to: ALICE_ACI, text: 'Noch eine' });
        expect(keysOfAlice()).toBe(0);
        expect(rig.server.delivered.map((d) => d.to).join()).toBe('alice.1,alice.4,self.1,self.3');

        await sender.close();
        await session.close();
      });
    });
  });
};
