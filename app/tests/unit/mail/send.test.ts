import { describe, expect, it } from '@gjsify/unit';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MAIL_MANIFEST, contentTypeFor, readAttachments } from '@curlew/imap';
import { MailSender } from '@curlew/imap/send';
import type { MessageBackend, SendPermit, SmtpTarget } from '@curlew/protocol';

import { sendAsAgent, sendMessage } from '../../../src/core/actions/send.ts';
import { startDummyServer } from '../smtp/dummy-server.ts';
import type { DummyServer } from '../smtp/dummy-server.ts';

// Synthetic only: a dummy server on 127.0.0.1 created and closed per case, example.invalid
// addresses, and a secret conspicuous enough to find with `includes`.
const ACCOUNT = 'goa-account-1';
const FROM = 'sender@example.invalid';
const OWNER = 'owner@example.invalid';
const OTHER = 'other@example.invalid';
const PASSWORD = 'SECRET-pa55w0rd-for-tests';

const PERMIT: SendPermit = { account: ACCOUNT, addresses: [OWNER] };

function targetFor(port: number): SmtpTarget {
  return {
    accountId: ACCOUNT,
    from: FROM,
    host: '127.0.0.1',
    port,
    user: FROM,
    security: 'none',
    getPassword: () => PASSWORD,
  };
}

function mailBackend(port: number, onOpen: () => void): MessageBackend {
  return {
    manifest: MAIL_MANIFEST,
    listAccounts: async () => [{ id: ACCOUNT, identity: FROM, provider: 'imap_smtp' }],
    openSender: async (_id: string, permit: SendPermit) => {
      onOpen();
      return new MailSender(targetFor(port), permit);
    },
  } as unknown as MessageBackend;
}

async function withServer<T>(body: (server: DummyServer) => Promise<T>): Promise<T> {
  const server = await startDummyServer();
  try {
    return await body(server);
  } finally {
    await server.close();
  }
}

/** A directory with a config the case writes, removed afterwards. */
async function withConfig<T>(
  config: unknown,
  body: (paths: { dir: string; configPath: string }) => Promise<T>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'curlew-mail-send-'));
  try {
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify(config));
    return await body({ dir, configPath });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const granted = { grants: [{ capability: 'mail.send', target: `${ACCOUNT}/${OWNER}` }] };

export default async () => {
  await describe('the mail sender is behind the permit', async () => {
    await it('refuses an address the permit does not name, before connecting', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        let refused = false;
        try {
          await sender.send({ to: OTHER, text: 'Hallo' });
        } catch {
          refused = true;
        }
        expect(refused).toBe(true);
        expect(server.dialogue.commands.length).toBe(0);
        expect(server.dialogue.messages.length).toBe(0);
      });
    });

    await it('sends one plain-text message to the granted address and returns its id', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        const sent = await sender.send({ to: OWNER, text: 'Hallo\n', subject: 'Testbetreff' });

        expect(sent.target).toBe(OWNER);
        expect(/^<[0-9a-f]{32}@example\.invalid>$/.test(sent.id)).toBe(true);
        expect(sent.sentAt.length > 0).toBe(true);
        expect(server.dialogue.messages.length).toBe(1);

        const raw = server.dialogue.messages[0];
        expect(raw.includes('To: owner@example.invalid')).toBe(true);
        expect(raw.includes('Subject: Testbetreff')).toBe(true);
        expect(raw.includes('Hallo')).toBe(true);
        // The credential is a parameter of the connection, never part of what a caller sees.
        expect(JSON.stringify(sent).includes(PASSWORD)).toBe(false);
      });
    });

    await it('reacts with a reaction mail that answers the target', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        await sender.react({
          to: OWNER,
          target: { remoteId: '<t1@example.org>', emailChat: true },
          emoji: '👍',
        });
        const raw = server.dialogue.messages[0];
        expect(raw.includes('Content-Disposition: reaction')).toBe(true);
        expect(raw.includes('Chat-Version: 1.0')).toBe(true);
        expect(raw.includes('In-Reply-To: <t1@example.org>')).toBe(true);
      });
    });

    await it('edits and deletes through Chat-Edit and Chat-Delete without angle brackets', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        const target = { remoteId: '<t1@example.invalid>', emailChat: true, fromSelf: true };
        await sender.edit({ to: OWNER, target, text: 'Hello world!' });
        await sender.delete({ to: OWNER, target });
        const [edited, deleted] = server.dialogue.messages;
        expect(edited.includes('Chat-Edit: t1@example.invalid')).toBe(true);
        expect(edited.includes('Hello world!')).toBe(true);
        expect(deleted.includes('Chat-Delete: t1@example.invalid')).toBe(true);
      });
    });

    await it('refuses to edit or delete what is not the own message of a Delta Chat peer, sending nothing', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        let refused = 0;
        for (const target of [
          { remoteId: '<t1@example.invalid>', emailChat: true },
          { remoteId: '<t1@example.invalid>', fromSelf: true },
        ]) {
          try {
            await sender.edit({ to: OWNER, target, text: 'x' });
          } catch {
            refused++;
          }
          try {
            await sender.delete({ to: OWNER, target });
          } catch {
            refused++;
          }
        }
        expect(refused).toBe(4);
        expect(server.dialogue.messages.length).toBe(0);
      });
    });

    await it('refuses to react to a message that is not a Delta Chat one, sending nothing', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        let refused = false;
        try {
          await sender.react({ to: OWNER, target: { remoteId: '<t1@example.org>' }, emoji: '👍' });
        } catch {
          refused = true;
        }
        expect(refused).toBe(true);
        expect(server.dialogue.messages.length).toBe(0);
      });
    });

    await it('asks for a read receipt only in a Delta Chat message that opts in', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        await sender.send({ to: OWNER, text: 'a', emailChat: true, readReceipt: true });
        await sender.send({ to: OWNER, text: 'b', readReceipt: true });
        await sender.send({ to: OWNER, text: 'c', emailChat: true });
        const [asked, plain, notAsked] = server.dialogue.messages;
        expect(asked.includes(`Chat-Disposition-Notification-To: <${FROM}>`)).toBe(true);
        expect(plain.includes('Disposition-Notification-To')).toBe(false);
        expect(notAsked.includes('Disposition-Notification-To')).toBe(false);
      });
    });

    await it('writes a read receipt that names the message it confirms', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        await sender.readReceipt({ to: OWNER, target: { remoteId: '<t1@example.org>', emailChat: true } });
        const raw = server.dialogue.messages[0];
        expect(/Content-Type: multipart\/report; report-type=disposition-notification/.test(raw)).toBe(true);
        expect(raw.includes('Original-Message-ID: <t1@example.org>')).toBe(true);
        expect(raw.includes('; displayed')).toBe(true);
        expect(raw.includes('In-Reply-To: <t1@example.org>')).toBe(true);
      });
    });

    await it('refuses a read receipt for a message that is not a Delta Chat one, sending nothing', async () => {
      await withServer(async (server) => {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        let refused = 0;
        for (const target of [
          { remoteId: '<t1@example.org>' },
          { remoteId: 'no-brackets', emailChat: true },
        ]) {
          try {
            await sender.readReceipt({ to: OWNER, target });
          } catch {
            refused++;
          }
        }
        expect(refused).toBe(2);
        expect(server.dialogue.messages.length).toBe(0);
      });
    });

    await it('keeps the password out of an SMTP error', async () => {
      const server = await startDummyServer({ rejectAuthEchoing: PASSWORD });
      try {
        const sender = new MailSender(targetFor(server.port), PERMIT);
        let message = '';
        try {
          await sender.send({ to: OWNER, text: 'Hallo' });
        } catch (err) {
          message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
        }
        expect(message.length > 0).toBe(true);
        expect(message.includes(PASSWORD)).toBe(false);
        expect(server.dialogue.messages.length).toBe(0);
      } finally {
        await server.close();
      }
    });
  });

  await describe('the send action picks the backend from the account and the grant', async () => {
    await it('sends through mail.send and writes the log line without the text', async () => {
      await withServer(async (server) => {
        await withConfig(granted, async ({ dir, configPath }) => {
          let opened = 0;
          const out = await sendMessage({
            accountId: ACCOUNT,
            to: OWNER,
            text: 'Hallo',
            subject: 'Testbetreff',
            frontend: 'cli',
            dbPath: join(dir, 'index.db'),
            configPath,
            writeLogPath: join(dir, 'writes.log'),
            backend: mailBackend(server.port, () => opened++),
          });

          expect(opened).toBe(1);
          expect(out.backend).toBe('mail');
          expect(out.target).toBe(`${ACCOUNT}/${OWNER}`);
          expect(out.conversationId === undefined).toBe(true);
          expect(out.messageId === undefined).toBe(true);
          expect(server.dialogue.messages.length).toBe(1);

          const line = JSON.parse(readFileSync(join(dir, 'writes.log'), 'utf8').trim());
          expect(line.capability).toBe('mail.send');
          expect(line.target).toBe(`${ACCOUNT}/${OWNER}`);
          expect(line.id).toBe(out.originId);
          expect(line.text === undefined).toBe(true);
          expect(JSON.stringify(line).includes(PASSWORD)).toBe(false);
        });
      });
    });

    await it('refuses without a grant, before opening any sender', async () => {
      await withServer(async (server) => {
        for (const config of [
          { grants: [] },
          // A grant for another address of this account is not this address's grant.
          { grants: [{ capability: 'mail.send', target: `${ACCOUNT}/${OTHER}` }] },
        ]) {
          await withConfig(config, async ({ dir, configPath }) => {
            let opened = 0;
            let refused = false;
            try {
              await sendAsAgent({
                accountId: ACCOUNT,
                to: OWNER,
                text: 'Hallo',
                frontend: 'cli',
                dbPath: join(dir, 'index.db'),
                configPath,
                writeLogPath: join(dir, 'writes.log'),
                backend: mailBackend(server.port, () => opened++),
              });
            } catch {
              refused = true;
            }
            expect(refused).toBe(true);
            expect(opened).toBe(0);
          });
        }
        expect(server.dialogue.commands.length).toBe(0);
      });
    });
  });

  await describe('mail attachments', async () => {
    // Synthetic bytes that look like a PDF header; 0xff/0x00 make sure nothing is text-decoded.
    const PDF_BYTES = Buffer.concat([
      Buffer.from('%PDF-1.4\n'),
      Buffer.from([0x00, 0xff, 0x10, 0x80]),
      Buffer.from('\n%%EOF\n'),
    ]);

    async function withFiles<T>(body: (dir: string) => Promise<T>): Promise<T> {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-mail-attach-'));
      try {
        return await body(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    async function refusal(promise: Promise<unknown>): Promise<string> {
      try {
        await promise;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
      return '';
    }

    await it('delivers a file as a base64 attachment under its base name, and logs name and size only', async () => {
      await withServer(async (server) => {
        await withFiles(async (files) => {
          const path = join(files, 'rechnung.pdf');
          writeFileSync(path, PDF_BYTES);
          await withConfig(granted, async ({ dir, configPath }) => {
            const out = await sendMessage({
              accountId: ACCOUNT,
              to: OWNER,
              text: 'Anbei',
              subject: 'Mit Anhang',
              attachments: [path],
              frontend: 'mcp',
              dbPath: join(dir, 'index.db'),
              configPath,
              writeLogPath: join(dir, 'writes.log'),
              backend: mailBackend(server.port, () => {}),
            });

            expect(server.dialogue.messages.length).toBe(1);
            const raw = server.dialogue.messages[0];
            expect(raw.includes('filename=rechnung.pdf') || raw.includes('filename="rechnung.pdf"')).toBe(
              true,
            );
            expect(raw.includes('application/pdf')).toBe(true);
            expect(raw.includes('Content-Transfer-Encoding: base64')).toBe(true);
            expect(raw.replace(/\s+/g, '').includes(PDF_BYTES.toString('base64'))).toBe(true);
            expect(out.attachments).toStrictEqual([{ filename: 'rechnung.pdf', size: PDF_BYTES.length }]);

            const logText = readFileSync(join(dir, 'writes.log'), 'utf8');
            const line = JSON.parse(logText.trim());
            expect(line.attachments).toStrictEqual([{ filename: 'rechnung.pdf', size: PDF_BYTES.length }]);
            expect(logText.includes(PDF_BYTES.toString('base64'))).toBe(false);
            expect(logText.includes('%PDF')).toBe(false);
            expect(logText.includes(files)).toBe(false);
          });
        });
      });
    });

    await it('refuses a relative path, a directory, a missing file and a link to a directory, sending nothing', async () => {
      await withServer(async (server) => {
        await withFiles(async (files) => {
          const sub = join(files, 'sub');
          mkdirSync(sub);
          const link = join(files, 'link.pdf');
          symlinkSync(sub, link);
          for (const path of ['relative/rechnung.pdf', sub, join(files, 'missing.pdf'), link]) {
            const sender = new MailSender(targetFor(server.port), PERMIT);
            const message = await refusal(sender.send({ to: OWNER, text: 'x', attachments: [{ path }] }));
            expect(message.length > 0).toBe(true);
          }
        });
        expect(server.dialogue.commands.length).toBe(0);
        expect(server.dialogue.messages.length).toBe(0);
      });
    });

    await it('follows a link to a regular file once', async () => {
      await withServer(async (server) => {
        await withFiles(async (files) => {
          const real = join(files, 'real.txt');
          writeFileSync(real, 'synthetic');
          const link = join(files, 'alias.txt');
          symlinkSync(real, link);
          const sender = new MailSender(targetFor(server.port), PERMIT);
          const sent = await sender.send({ to: OWNER, text: 'x', attachments: [{ path: link }] });
          expect(sent.attachments).toStrictEqual([{ filename: 'alias.txt', size: 9 }]);
        });
      });
    });

    await it('refuses a file over the size limit and a set over the total, sending nothing', async () => {
      await withFiles(async (files) => {
        const a = join(files, 'a.bin');
        const b = join(files, 'b.bin');
        writeFileSync(a, Buffer.alloc(100));
        writeFileSync(b, Buffer.alloc(100));
        expect(
          (await refusal(Promise.resolve().then(() => readAttachments([{ path: a }], { perFile: 99 }))))
            .length > 0,
        ).toBe(true);
        expect(
          (
            await refusal(
              Promise.resolve().then(() =>
                readAttachments([{ path: a }, { path: b }], { perFile: 100, total: 150 }),
              ),
            )
          ).length > 0,
        ).toBe(true);
        expect(readAttachments([{ path: a }, { path: b }], { perFile: 100, total: 200 }).length).toBe(2);
        expect(contentTypeFor('x.unknownext')).toBe('application/octet-stream');
      });
    });

    await it('refuses attachments on a backend that cannot carry them, before opening a sender', async () => {
      await withServer(async (server) => {
        await withFiles(async (files) => {
          const path = join(files, 'a.pdf');
          writeFileSync(path, PDF_BYTES);
          await withConfig(granted, async ({ dir, configPath }) => {
            let opened = 0;
            const backend = mailBackend(server.port, () => opened++);
            const noFiles = {
              ...backend,
              manifest: {
                ...MAIL_MANIFEST,
                capabilities: { ...MAIL_MANIFEST.capabilities, attachments: false },
              },
            } as unknown as MessageBackend;
            const message = await refusal(
              sendMessage({
                accountId: ACCOUNT,
                to: OWNER,
                text: 'x',
                attachments: [path],
                frontend: 'cli',
                dbPath: join(dir, 'index.db'),
                configPath,
                writeLogPath: join(dir, 'writes.log'),
                backend: noFiles,
              }),
            );
            expect(message.includes('cannot send attachments')).toBe(true);
            // Mail takes the file but not a description: said, not dropped.
            const described = await refusal(
              sendMessage({
                accountId: ACCOUNT,
                to: OWNER,
                text: 'x',
                attachments: [path],
                descriptions: { [path]: 'An offer' },
                frontend: 'window',
                dbPath: join(dir, 'index.db'),
                configPath,
                writeLogPath: join(dir, 'writes.log'),
                backend,
              }),
            );
            expect(described).toContain('cannot send a description');
            expect(opened).toBe(0);
          });
        });
        expect(server.dialogue.commands.length).toBe(0);
      });
    });
  });
};
