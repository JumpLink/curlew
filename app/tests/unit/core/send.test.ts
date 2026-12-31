import { applyGrantGate, requiresCapability } from '@gjsify/mcp';
import { describe, expect, it } from '@gjsify/unit';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chatConversationId, getConversation, recordSentChatMessage } from '@curlew/store';
import {
  chatMessage,
  GrantedXmppSession,
  isOwnBareJid,
  isArrivalHint,
  validateImageUrl,
  XMPP_MANIFEST,
  XmppSender,
} from '@curlew/xmpp';
import type { EncryptedStanza, XmppBackend, XmppLink } from '@curlew/xmpp';
import xml from '@xmpp/xml';

import { permitFor, recordDelivered, sendAsAgent, sendMessage } from '../../../src/core/actions/send.ts';
import { openIndex } from '../../../src/core/actions/index-sync.ts';
import { waitReply } from '../../../src/core/actions/wait-reply.ts';
import type { AccessAsk, AccessPort, AccessReply } from '../../../src/core/access.ts';
import { appendWriteLog } from '../../../src/core/write-log.ts';
import { registerSendTools } from '../../../src/frontends/mcp/tools/send.ts';
import { freshDb } from '../store/fixtures.ts';
import { createRecorder } from '../mcp/recorder.ts';

const ACCOUNT = 'xmpp-abc123';
const OWNER = 'owner@example.org';
const ACCOUNT_INFO = { id: ACCOUNT, identity: 'bot@example.org', provider: 'xmpp' };
const GRANTS = [{ capability: 'xmpp.send' as const, target: `${ACCOUNT}/${OWNER}` }];

function fakeLink(
  sent: Array<[string, string, string]>,
  oob: string[] = [],
  encrypted: EncryptedStanza[] = [],
): XmppLink {
  return {
    jid: 'bot@example.org',
    roster: async () => [],
    bookmarks: async () => [],
    features: async () => new Set(),
    avatar: async () => null,
    mam: async () => ({ entries: [], complete: true }),
    close: async () => {},
    sendChat: async (to, id, body, oobUrl) => {
      sent.push([to, id, body]);
      if (oobUrl !== undefined) oob.push(oobUrl);
    },
    sendReaction: async () => {},
    sendCorrection: async () => {},
    sendRetraction: async () => {},
    sendEncrypted: async (to, id, stanza, fallback) => {
      sent.push([to, id, fallback ?? '']);
      encrypted.push(stanza);
    },
    roomInfo: async () => null,
    joinRoom: async () => {
      throw new Error('no rooms in this fake');
    },
    leaveRoom: async () => {},
    roomMembers: async () => [],
    uploadSlot: async () => {
      throw new Error('no upload in this fake');
    },
    putFile: async () => {},
    goAvailable: async () => {},
    pepGet: async () => undefined,
    pepSet: async () => {},
    onArrival: () => () => {},
    onClosed: () => {},
  };
}

export default async () => {
  await describe('xmpp stanzas for sending', async () => {
    await it('builds a plain chat message with origin-id, receipt request and markable', async () => {
      const m = chatMessage({ to: OWNER, id: 'id-1', body: 'hi' });
      expect(m.attrs.type).toBe('chat');
      expect(m.getChildText('body')).toBe('hi');
      expect(m.getChild('origin-id')?.attrs.id).toBe('id-1');
      expect(m.getChild('request') !== undefined).toBe(true);
      expect(m.getChild('markable') !== undefined).toBe(true);
      expect(m.getChild('encrypted') === undefined).toBe(true);
    });

    await it('adds an XEP-0066 oob reference only when asked', async () => {
      const url = 'https://example.org/a.jpg';
      const m = chatMessage({ to: OWNER, id: 'id-2', body: url, oobUrl: url });
      const x = m.getChild('x', 'jabber:x:oob');
      expect(x?.getChildText('url')).toBe(url);
      expect(m.getChildText('body')).toBe(url);
      expect(
        chatMessage({ to: OWNER, id: 'id-3', body: 'hi' }).getChild('x', 'jabber:x:oob') === undefined,
      ).toBe(true);
    });

    await it('treats a message with a body as an arrival hint, a bare chat state as none', async () => {
      expect(isArrivalHint(xml('message', { type: 'chat' }, xml('body', {}, 'x')))).toBe(true);
      expect(
        isArrivalHint(
          xml('message', { type: 'chat' }, xml('active', { xmlns: 'http://jabber.org/protocol/chatstates' })),
        ),
      ).toBe(false);
      expect(isArrivalHint(xml('presence'))).toBe(false);
    });

    await it('recognises a reply with a fallback quote and legacy OMEMO without a body', async () => {
      const reply = xml(
        'message',
        { type: 'chat' },
        xml('body', {}, '> quoted\nanswer'),
        xml('reply', { xmlns: 'urn:xmpp:reply:0', id: 'x', to: 'a@example.org' }),
        xml('fallback', { xmlns: 'urn:xmpp:fallback:0', for: 'urn:xmpp:reply:0' }),
      );
      expect(isArrivalHint(reply)).toBe(true);
      const legacy = xml(
        'message',
        { type: 'chat' },
        xml('encrypted', { xmlns: 'eu.siacs.conversations.axolotl' }),
      );
      expect(isArrivalHint(legacy)).toBe(true);
      const mam = xml('message', {}, xml('result', { xmlns: 'urn:xmpp:mam:2' }, xml('forwarded')));
      expect(isArrivalHint(mam)).toBe(false);
    });
  });

  await describe('the send grant', async () => {
    await it('lists only the granted addresses of that account in the permit', async () => {
      expect(permitFor(GRANTS, ACCOUNT).addresses.join()).toBe(OWNER);
      expect(permitFor(GRANTS, 'xmpp-other').addresses.length).toBe(0);
    });

    await it('GrantedXmppSession refuses an address outside the permit and writes nothing', async () => {
      const sent: Array<[string, string, string]> = [];
      const session = new GrantedXmppSession(fakeLink(sent), permitFor(GRANTS, ACCOUNT), () => 'oid');
      let failed = false;
      try {
        await session.send('other@example.org', 'x');
      } catch {
        failed = true;
      }
      expect(failed).toBe(true);
      expect(sent.length).toBe(0);
      const ok = await session.send(OWNER, 'hello');
      expect(ok.originId).toBe('oid');
      expect(sent.length).toBe(1);
    });
  });

  await describe('sending an image', async () => {
    await it('accepts only plain https URLs', async () => {
      expect(validateImageUrl('https://example.org/a b'.replace(' ', '%20'))).toBe(
        'https://example.org/a%20b',
      );
      for (const bad of [
        'http://example.org/a.jpg',
        'ftp://example.org/a.jpg',
        'javascript:alert(1)',
        'https://user:pw@example.org/a.jpg',
        'https://example.org/a b.jpg',
        'https://example.org/a\n.jpg',
        'not a url',
        `https://example.org/${'a'.repeat(2_000)}`,
      ]) {
        let refused = false;
        try {
          validateImageUrl(bad);
        } catch {
          refused = true;
        }
        expect(refused).toBe(true);
      }
    });

    await it('sends body = URL with the same URL as oob, and checks the permit first', async () => {
      const sent: Array<[string, string, string]> = [];
      const oob: string[] = [];
      const session = new GrantedXmppSession(fakeLink(sent, oob), permitFor(GRANTS, ACCOUNT), () => 'img-1');
      let refused = false;
      try {
        await session.sendImage('other@example.org', 'https://example.org/a.jpg');
      } catch {
        refused = true;
      }
      expect(refused).toBe(true);
      expect(sent.length).toBe(0);
      const out = await session.sendImage(OWNER, 'https://example.org/a.jpg');
      expect(out.originId).toBe('img-1');
      expect(sent[0][2]).toBe('https://example.org/a.jpg');
      expect(oob.join()).toBe('https://example.org/a.jpg');
    });
  });

  await describe('the sent message in the index', async () => {
    await it('is stored as own message and found by since/incomingOnly', async () => {
      const db = freshDb();
      const rec = recordSentChatMessage(db, {
        backend: 'xmpp',
        account: ACCOUNT_INFO,
        chatRemoteId: OWNER,
        clientId: 'oid',
        text: 'ping',
        sentAt: '2026-01-01T10:00:00.000Z',
      });
      expect(rec.conversationId).toBe(chatConversationId('xmpp', ACCOUNT, OWNER));
      const all = getConversation(db, rec.conversationId, { includeBodies: true });
      expect(all?.messages.length).toBe(1);
      expect(all?.messages[0].fromSelf).toBe(true);
      const incoming = getConversation(db, rec.conversationId, { incomingOnly: true });
      expect(incoming?.messages.length).toBe(0);
    });

    await it('waitReply times out without a reply', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-wait-'));
      try {
        const out = await waitReply({
          accountId: ACCOUNT,
          peer: OWNER,
          after: '2026-01-01T10:00:00.000Z',
          timeoutS: 0,
          dbPath: ':memory:',
          configPath: join(dir, 'none.json'),
        });
        expect(out.status).toBe('timeout');
        expect(out.cursor).toBe('2026-01-01T10:00:00.000Z');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  await describe('waiting for a reply as an agent', async () => {
    // The peer is one person with a second address, which a rule closes.
    const PHONE = '+15550100';
    const wait = async (rules: unknown[], arrives: 'before' | 'while waiting') => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-wait-access-'));
      try {
        const dbPath = join(dir, 'index.db');
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ ui: { ai: true }, agentAccess: { rules } }));
        const id = chatConversationId('xmpp', ACCOUNT, OWNER);
        const receive = () => {
          const db = openIndex(dbPath);
          try {
            db.prepare(
              `INSERT INTO conversations (id, backend, account_id, kind, classification, classification_reason)
               VALUES (?, 'xmpp', ?, 'direct', 'chat', 'synthetic')`,
            ).run(id, ACCOUNT);
            db.prepare(
              `INSERT INTO conversation_messages (id, conversation_id, backend, account_id, presentation,
                 from_self, sent_at, seen, has_attachments, classification, classification_reason, remote_id, body)
               VALUES ('m-1', ?, 'xmpp', ?, 'bubble', 0, '2026-01-01T10:00:01.000Z', 0, 0, 'chat', 'synthetic',
                 'r-1', 'answer')`,
            ).run(id, ACCOUNT);
            db.prepare(`INSERT INTO participants (id, display_name) VALUES ('p-1', 'Anna')`).run();
            const address = db.prepare(
              `INSERT INTO participant_addresses (participant_id, kind, value) VALUES ('p-1', ?, ?)`,
            );
            address.run('xmpp', OWNER);
            address.run('phone', PHONE);
            db.prepare(
              `INSERT INTO conversation_participants (conversation_id, participant_id) VALUES (?, 'p-1')`,
            ).run(id);
          } finally {
            db.close();
          }
        };
        if (arrives === 'before') receive();
        let asked = 0;
        const out = await waitReply({
          accountId: ACCOUNT,
          peer: OWNER,
          after: '2026-01-01T10:00:00.000Z',
          timeoutS: 5,
          dbPath,
          configPath,
          agent: {
            frontend: 'mcp',
            isSelf: async () => false,
            port: {
              request: async () => {
                asked += 1;
                return { allowed: true, reason: 'once' };
              },
            },
          },
          sleep: async () => {
            if (arrives === 'while waiting') receive();
          },
        });
        return { status: out.status, asked };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    for (const arrives of ['before', 'while waiting'] as const) {
      await it(`asks once and returns a reply that is there ${arrives}`, async () => {
        const out = await wait([], arrives);
        expect(out.status).toBe('reply');
        expect(out.asked).toBe(1);
      });

      await it(`refuses a reply that is there ${arrives} when a rule denies another address of the person`, async () => {
        const rules = [
          { account: ACCOUNT, contact: OWNER, read: 'allow' },
          { account: ACCOUNT, contact: PHONE, read: 'deny' },
        ];
        await expect(wait(rules, arrives)).rejects.toThrow(/denied/);
      });
    }
  });

  await describe('reply references', async () => {
    await it('returns the id a reply references, and waitReply carries it', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-reply-'));
      try {
        const dbPath = join(dir, 'index.db');
        const sent: Array<[string, string, string]> = [];
        const session = new GrantedXmppSession(fakeLink(sent), permitFor(GRANTS, ACCOUNT), () => 'oid-1');
        const out = await session.send(OWNER, 'question');
        // The stanza id and the origin-id are one value, so either spelling in <reply id> matches.
        expect(sent[0][1]).toBe(out.originId);
        expect(chatMessage({ to: OWNER, id: out.originId, body: 'x' }).getChild('origin-id')?.attrs.id).toBe(
          out.originId,
        );

        const rec = recordDelivered(dbPath, ACCOUNT_INFO, { ...out, text: 'question' });
        const db = openIndex(dbPath);
        try {
          const insert = (remote: string, at: string, replyTo: string | null) =>
            db
              .prepare(
                `INSERT INTO conversation_messages (id, conversation_id, backend, account_id, presentation,
                   from_self, sent_at, seen, has_attachments, classification, classification_reason,
                   remote_id, body, remote_seq, reply_to_client_id)
                 VALUES (?, ?, 'xmpp', ?, 'bubble', 0, ?, 0, 0, 'conversational', 'chat-member', ?, 'answer', ?, ?)`,
              )
              .run(`m-${remote}`, rec.conversationId, ACCOUNT, at, remote, Date.parse(at), replyTo);
          insert('a1', '2026-01-01T10:00:01.000Z', 'oid-1');
          insert('a2', '2026-01-01T10:00:02.000Z', null);
        } finally {
          db.close();
        }
        const waited = await waitReply({
          accountId: ACCOUNT,
          peer: OWNER,
          after: '2026-01-01T10:00:00.000Z',
          timeoutS: 0,
          dbPath,
          configPath: join(dir, 'none.json'),
        });
        expect(waited.status).toBe('reply');
        expect(waited.messages.map((m) => m.replyToId).join()).toBe('oid-1,');
        expect(waited.messages[1].replyToId).toBe(null);
        expect('replyToClientId' in waited.messages[0]).toBe(false);
        const only = await waitReply({
          accountId: ACCOUNT,
          peer: OWNER,
          after: '2026-01-01T10:00:00.000Z',
          timeoutS: 0,
          replyTo: 'oid-1',
          dbPath,
          configPath: join(dir, 'none.json'),
        });
        expect(only.messages.length).toBe(1);
        expect(only.messages[0].replyToId).toBe('oid-1');
        const none = await waitReply({
          accountId: ACCOUNT,
          peer: OWNER,
          after: '2026-01-01T10:00:00.000Z',
          timeoutS: 0,
          replyTo: 'other',
          dbPath,
          configPath: join(dir, 'none.json'),
        });
        expect(none.status).toBe('timeout');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  await describe('the write log', async () => {
    await it('appends a line without any message text', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-log-'));
      try {
        const path = join(dir, 'sub', 'writes.log');
        appendWriteLog(
          { capability: 'xmpp.send', target: `${ACCOUNT}/${OWNER}`, frontend: 'cli', id: 'oid' },
          { path },
        );
        const line = JSON.parse(readFileSync(path, 'utf8').trim());
        expect(line.id).toBe('oid');
        expect(line.text === undefined).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  await describe('the grant gate with send_message-shaped tools', async () => {
    const register = (rec: ReturnType<typeof createRecorder>) =>
      rec.server.registerTool(
        'send',
        requiresCapability(
          { inputSchema: {}, annotations: { readOnlyHint: false } },
          {
            capability: 'xmpp.send',
            targetOf: (a: { account: string; to: string }) => `${a.account}/${a.to}`,
          },
        ) as never,
        (async () => 'reached') as never,
      );

    await it('drops the tool without a grant', async () => {
      const rec = createRecorder();
      applyGrantGate(rec.server, []);
      register(rec);
      expect(rec.names().length).toBe(0);
    });

    await it('serves it with a grant and refuses a call to another address', async () => {
      const rec = createRecorder();
      applyGrantGate(rec.server, GRANTS);
      register(rec);
      expect(rec.names().join()).toBe('send');
      const bad = (await rec.handler('send')({ account: ACCOUNT, to: 'x@example.org' })) as {
        isError?: boolean;
      };
      expect(bad.isError).toBe(true);
      expect(await rec.handler('send')({ account: ACCOUNT, to: OWNER })).toBe('reached');
    });
  });

  await describe('a delivered message the index cannot take', async () => {
    await it('is reported, not thrown: a retry would send it twice', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-send-'));
      try {
        // A file where the index directory should be: opening the index fails.
        writeFileSync(join(dir, 'blocked'), '');
        const result = recordDelivered(join(dir, 'blocked', 'index.db'), ACCOUNT_INFO, {
          chatJid: OWNER,
          originId: 'id-1',
          text: 'hi',
          sentAt: '2026-08-06T12:00:00.000Z',
        });
        expect(result.messageId).toBe(null);
        expect(result.conversationId).toBe(chatConversationId('xmpp', ACCOUNT, OWNER));
        expect(typeof result.indexError).toBe('string');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
  await describe('sending without and with a grant (ADR 0008)', async () => {
    const world = async (
      grants: unknown[],
      body: (w: {
        agent: (to: string, port?: AccessPort) => Promise<unknown>;
        person: (to: string) => Promise<unknown>;
        sent: Array<[string, string, string]>;
        logged: () => boolean;
        logText: () => string;
      }) => Promise<void>,
      extraConfig: Record<string, unknown> = {},
      seed?: (db: ReturnType<typeof openIndex>) => void,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-adr8-'));
      try {
        if (seed) {
          const db = openIndex(join(dir, 'index.db'));
          try {
            seed(db);
          } finally {
            db.close();
          }
        }
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ ui: { ai: true }, grants, ...extraConfig }));
        const sent: Array<[string, string, string]> = [];
        let n = 0;
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          isSelfAddress: async (_id: string, to: string) => isOwnBareJid(ACCOUNT_INFO.identity, to),
          openSender: async (_id: string, permit: ReturnType<typeof permitFor>) =>
            new XmppSender(new GrantedXmppSession(fakeLink(sent), permit, () => `id-${++n}`)),
        } as unknown as XmppBackend;
        const send = (call: typeof sendMessage) => (to: string, port?: AccessPort) =>
          call({
            accountId: ACCOUNT,
            to,
            text: 'hi — a secret text',
            frontend: 'cli',
            ...(port ? { agent: { port } } : {}),
            dbPath: join(dir, 'index.db'),
            configPath,
            writeLogPath: join(dir, 'write.log'),
            backend,
          });
        await body({
          agent: send(sendAsAgent),
          person: send(sendMessage),
          sent,
          logged: () => existsSync(join(dir, 'write.log')),
          logText: () =>
            existsSync(join(dir, 'write.log')) ? readFileSync(join(dir, 'write.log'), 'utf8') : '',
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    await it('refuses an agent send no grant names, before anything is sent or logged', async () => {
      await world([], async ({ agent, sent, logged }) => {
        await expect(agent(OWNER)).rejects.toThrow(/needs approval/);
        expect(sent.length).toBe(0);
        expect(logged()).toBe(false);
      });
      await world(GRANTS, async ({ agent, sent }) => {
        await expect(agent('other@example.org')).rejects.toThrow(/needs approval/);
        expect(sent.length).toBe(0);
      });
    });

    await it('lets an agent send to the granted pair, and logs it', async () => {
      await world(GRANTS, async ({ agent, sent, logged }) => {
        await agent(OWNER);
        expect(sent.length).toBe(1);
        expect(sent[0][0]).toBe(OWNER);
        expect(logged()).toBe(true);
      });
    });

    await it('keeps an agent to the protocol a person is pinned to', async () => {
      const seed = (db: ReturnType<typeof openIndex>) =>
        db.exec(
          `INSERT INTO participant_addresses (participant_id, kind, value) VALUES ('p-owner', 'jid', '${OWNER}')`,
        );
      await world(
        GRANTS,
        async ({ agent, sent, logged }) => {
          await expect(agent(OWNER)).rejects.toThrow(/pinned to signal/);
          expect(sent.length).toBe(0);
          expect(logged()).toBe(false);
        },
        { pins: { 'p-owner': 'signal' } },
        seed,
      );
      await world(
        GRANTS,
        async ({ agent, person, sent }) => {
          await agent(OWNER);
          expect(sent.length).toBe(1);
          await person(OWNER);
          expect(sent.length).toBe(2);
        },
        { pins: { 'p-owner': 'xmpp' } },
        seed,
      );
      // A pin on another id of a merged group binds the whole group; an unknown target is not pinned.
      await world(
        GRANTS,
        async ({ agent }) => {
          await expect(agent(OWNER)).rejects.toThrow(/pinned to signal/);
        },
        { mergedPeople: [['p-a', 'p-owner']], pins: { 'p-a': 'signal' } },
        seed,
      );
      await world(
        GRANTS,
        async ({ agent, sent }) => {
          await agent(OWNER);
          expect(sent.length).toBe(1);
        },
        { pins: { 'p-owner': 'signal' } },
      );
    });

    await it('puts a chat file to the person even where a rule allows the send', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-adr8-files-'));
      try {
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ grants: GRANTS }));
        const file = join(dir, 'notes.txt');
        writeFileSync(file, 'x');
        const sent: Array<[string, string, string]> = [];
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          isSelfAddress: async (_id: string, to: string) => isOwnBareJid(ACCOUNT_INFO.identity, to),
          openSender: async (_id: string, permit: ReturnType<typeof permitFor>) =>
            new XmppSender(new GrantedXmppSession(fakeLink(sent), permit)),
        } as unknown as XmppBackend;
        const asked: AccessAsk[] = [];
        const port = (reply: AccessReply | null): AccessPort => ({
          request: async (ask) => {
            asked.push(ask);
            return reply;
          },
        });
        const call = (to: string, access: AccessPort) =>
          sendAsAgent({
            accountId: ACCOUNT,
            to,
            text: 'see file',
            attachments: [file],
            frontend: 'cli',
            agent: { port: access },
            dbPath: join(dir, 'index.db'),
            configPath,
            writeLogPath: join(dir, 'write.log'),
            backend,
          });
        // The migrated rule allows text to OWNER; with a file it still asks, naming the file only.
        await expect(call(OWNER, port({ allowed: false, reason: 'denied' }))).rejects.toThrow(
          /declined in the prompt/,
        );
        expect(asked.length).toBe(1);
        expect((asked[0].attachments ?? []).join()).toBe('notes.txt');
        expect(sent.length).toBe(0);
        // The account's own address needs no yes.
        await expect(call(ACCOUNT_INFO.identity, port(null))).rejects.toThrow(/no upload/);
        expect(asked.length).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('sends nothing to a chat an agent may not read', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-write-needs-read-'));
      try {
        const configPath = join(dir, 'config.json');
        const conversation = chatConversationId('xmpp', ACCOUNT, OWNER);
        const rules = [
          { account: ACCOUNT, contact: OWNER, write: 'allow' },
          { account: ACCOUNT, conversation, read: 'deny' },
        ];
        writeFileSync(configPath, JSON.stringify({ ui: { ai: true }, grants: [], agentAccess: { rules } }));
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          isSelfAddress: async () => false,
          openSender: async () => {
            throw new Error('must not be opened');
          },
        } as unknown as XmppBackend;
        const port: AccessPort = { request: async () => ({ allowed: true, reason: 'once' }) };
        await expect(
          sendAsAgent({
            accountId: ACCOUNT,
            to: OWNER,
            text: 'hello',
            frontend: 'cli',
            agent: { port },
            dbPath: join(dir, 'index.db'),
            configPath,
            writeLogPath: join(dir, 'write.log'),
            backend,
          }),
        ).rejects.toThrow(/denies reading that chat/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('asks for a mail attachment too, and skips the question when files are allowed unasked', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-files-rule-'));
      try {
        const file = join(dir, 'notes.txt');
        writeFileSync(file, 'x');
        const asked: AccessAsk[] = [];
        const port: AccessPort = {
          request: async (ask) => {
            asked.push(ask);
            return { allowed: false, reason: 'denied' };
          },
        };
        const call = (configPath: string) =>
          sendAsAgent({
            accountId: ACCOUNT,
            to: OWNER,
            text: 'see file',
            attachments: [file],
            frontend: 'cli',
            agent: { port },
            dbPath: join(dir, 'index.db'),
            configPath,
            writeLogPath: join(dir, 'write.log'),
            backend: {
              manifest: { ...XMPP_MANIFEST, name: 'mail' },
              listAccounts: async () => [ACCOUNT_INFO],
              isSelfAddress: async () => false,
              openSender: async () => {
                throw new Error('sender reached');
              },
            } as unknown as XmppBackend,
          });
        const strict = join(dir, 'strict.json');
        writeFileSync(strict, JSON.stringify({ grants: GRANTS }));
        await expect(call(strict)).rejects.toThrow(/declined in the prompt/);
        expect(asked.length).toBe(1);

        const loose = join(dir, 'loose.json');
        writeFileSync(loose, JSON.stringify({ grants: GRANTS, agentAccess: { sendFilesUnasked: true } }));
        await expect(call(loose)).rejects.toThrow(/sender reached/);
        expect(asked.length).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it("always lets an agent send to the account's own address", async () => {
      await world([], async ({ agent, sent, logged }) => {
        await agent(ACCOUNT_INFO.identity);
        expect(sent.length).toBe(1);
        expect(logged()).toBe(true);
      });
    });

    await it('refuses a lookalike of the own JID without a grant', async () => {
      await world([], async ({ agent, sent }) => {
        await agent('bot@example.org');
        expect(sent.length).toBe(1);
        await expect(agent('bot@example.com')).rejects.toThrow(/needs approval/);
        await expect(agent('bot2@example.org')).rejects.toThrow(/needs approval/);
        await expect(agent('bot@example.org.evil.net')).rejects.toThrow(/needs approval/);
        expect(sent.length).toBe(1);
      });
    });

    await it('refuses everything without a grant when the backend cannot tell what is self', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-adr8-'));
      try {
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ ui: { ai: true }, grants: [] }));
        const sent: Array<[string, string, string]> = [];
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          openSender: async () => {
            throw new Error('must not be opened');
          },
        } as unknown as XmppBackend;
        await expect(
          sendAsAgent({
            accountId: ACCOUNT,
            to: ACCOUNT_INFO.identity,
            text: 'hi',
            frontend: 'cli',
            configPath,
            backend,
          }),
        ).rejects.toThrow(/needs approval/);
        const throwing = {
          ...backend,
          isSelfAddress: async () => {
            throw new Error('boom');
          },
        } as unknown as XmppBackend;
        await expect(
          sendAsAgent({
            accountId: ACCOUNT,
            to: ACCOUNT_INFO.identity,
            text: 'hi',
            frontend: 'cli',
            configPath,
            backend: throwing,
          }),
        ).rejects.toThrow(/needs approval/);
        expect(sent.length).toBe(0);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('serves send_message with zero grants: self goes through, anything else is refused', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-adr8-'));
      try {
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ ui: { ai: true }, grants: [] }));
        const sent: Array<[string, string, string]> = [];
        let n = 0;
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          isSelfAddress: async (_id: string, to: string) => isOwnBareJid(ACCOUNT_INFO.identity, to),
          openSender: async (_id: string, permit: ReturnType<typeof permitFor>) =>
            new XmppSender(new GrantedXmppSession(fakeLink(sent), permit, () => `id-${++n}`)),
        } as unknown as XmppBackend;
        const rec = createRecorder();
        // The tool is registered outside the gate, as the server does; the gate must not touch it.
        registerSendTools(rec.server, (params) =>
          sendAsAgent({
            ...params,
            configPath,
            backend,
            dbPath: join(dir, 'index.db'),
            writeLogPath: join(dir, 'write.log'),
          }),
        );
        applyGrantGate(rec.server, []);
        expect(rec.names().join()).toBe('send_message,message_react');
        expect(rec.find('send_message')?.description?.includes("person's own address")).toBe(true);
        const call = (to: string) =>
          rec.handler('send_message')({ account: ACCOUNT, to, text: 'hi' }) as Promise<{ isError?: boolean }>;
        expect((await call(ACCOUNT_INFO.identity)).isError === true).toBe(false);
        expect(sent.length).toBe(1);
        const refused = await call('someone@example.org');
        expect(refused.isError).toBe(true);
        expect(JSON.stringify(refused)).toContain('needs approval');
        expect(sent.length).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    await it('logs why an agent send went through — and never the text', async () => {
      const answer = (reply: AccessReply): AccessPort => ({ request: async () => reply });
      const reasonOfLog = (text: string): string =>
        String(JSON.parse(text.trim().split('\n').pop() ?? '{}').reason);
      await world(GRANTS, async ({ agent, logText }) => {
        await agent(OWNER);
        expect(reasonOfLog(logText())).toBe('migrated');
      });
      await world([], async ({ agent, logText }) => {
        await agent(ACCOUNT_INFO.identity);
        expect(reasonOfLog(logText())).toBe('self');
      });
      await world(
        [],
        async ({ agent, logText }) => {
          await agent(OWNER);
          expect(reasonOfLog(logText())).toBe('rule');
        },
        { agentAccess: { rules: [{ account: ACCOUNT, contact: OWNER, write: 'allow' }] } },
      );
      await world([], async ({ agent, logText, sent }) => {
        await agent(OWNER, answer({ allowed: true, reason: 'once' }));
        await agent(OWNER, answer({ allowed: true, reason: 'session' }));
        await agent(OWNER, answer({ allowed: true, reason: 'temporary' }));
        expect(
          logText()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l).reason),
        ).toEqualArray(['once', 'session', 'temporary']);
        expect(logText().includes('secret')).toBe(false);
        expect(sent.length).toBe(3);
      });
    });

    await it('refuses a deny rule and a refused prompt before anything is sent', async () => {
      await world(
        [],
        async ({ agent, sent, logged }) => {
          await expect(agent(OWNER)).rejects.toThrow(/denied by config\.agentAccess\.rules/);
          expect(sent.length).toBe(0);
          expect(logged()).toBe(false);
        },
        { agentAccess: { rules: [{ account: ACCOUNT, contact: OWNER, write: 'deny' }] } },
      );
      await world([], async ({ agent, sent }) => {
        await expect(
          agent(OWNER, { request: async () => ({ allowed: false, reason: 'timeout' }) }),
        ).rejects.toThrow(/within 2 minutes/);
        expect(sent.length).toBe(0);
      });
    });

    await it('lets the person send from an enabled account with no grant at all, and logs it', async () => {
      await world([], async ({ person, sent, logged }) => {
        await person(OWNER);
        expect(sent.length).toBe(1);
        expect(logged()).toBe(true);
      });
    });
  });

  await describe('sendMessage formats', async () => {
    const run = async (params: { text: string; format?: 'plain' | 'markdown'; clientId?: string }) => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-fmt-'));
      try {
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify({ grants: GRANTS }));
        const sent: Array<[string, string, string]> = [];
        const oob: string[] = [];
        let n = 0;
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          openSender: async (_id: string, permit: ReturnType<typeof permitFor>) =>
            new XmppSender(new GrantedXmppSession(fakeLink(sent, oob), permit, () => `id-${++n}`)),
        } as unknown as XmppBackend;
        const out = await sendMessage({
          accountId: ACCOUNT,
          to: OWNER,
          ...params,
          frontend: 'cli',
          dbPath: join(dir, 'index.db'),
          configPath,
          writeLogPath: join(dir, 'write.log'),
          backend,
        });
        return { out, sent, oob };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    await it('sends plain text unchanged by default, without parts', async () => {
      // XMPP honours the caller's own name for the send (ADR 0021 §2), so the origin-id is that
      // name and not the session's next minted id.
      const { out, sent } = await run({ text: '**not bold**', clientId: 'c-1' });
      expect(sent.length).toBe(1);
      expect(sent[0][2]).toBe('**not bold**');
      expect('parts' in out).toBe(false);
      expect('originIds' in out).toBe(false);
      expect(out.originId).toBe('c-1');
      expect(out.clientId).toBe('c-1');
    });

    await it('mints a name for a send that brought none', async () => {
      const { out } = await run({ text: 'hi' });
      expect(out.clientId.length > 0).toBe(true);
      expect(out.originId).toBe(out.clientId);
    });

    await it('markdown renders, reports parts and the first id as originId', async () => {
      const { out, sent } = await run({ text: '**bold**', format: 'markdown', clientId: 'c-2' });
      expect(sent.length).toBe(1);
      expect(sent[0][2]).toBe('*bold*');
      expect(out.parts).toBe(1);
      expect(out.originIds?.join()).toBe('c-2');
    });

    await it('markdown splits an over-long text into several messages', async () => {
      const line = 'x'.repeat(99);
      const text = Array.from({ length: 200 }, () => line).join('\n');
      const { out, sent } = await run({ text, format: 'markdown' });
      expect(sent.length > 1).toBe(true);
      expect(out.parts).toBe(sent.length);
      expect(out.originId).toBe(out.originIds?.[0]);
    });
  });

  await describe('sendMessage under config.encryption', async () => {
    /** Send with a config the case writes, and let it see what the session was opened with. */
    const run = async (
      config: unknown,
      body: (world: {
        send: () => Promise<unknown>;
        sent: Array<[string, string, string]>;
        opened: Array<Record<string, unknown>>;
      }) => Promise<void>,
    ) => {
      const dir = mkdtempSync(join(tmpdir(), 'curlew-required-'));
      try {
        const configPath = join(dir, 'config.json');
        writeFileSync(configPath, JSON.stringify(config));
        const sent: Array<[string, string, string]> = [];
        const opened: Array<Record<string, unknown>> = [];
        let n = 0;
        const backend = {
          manifest: XMPP_MANIFEST,
          listAccounts: async () => [ACCOUNT_INFO],
          openSender: async (
            _id: string,
            permit: ReturnType<typeof permitFor>,
            options: Record<string, unknown>,
          ) => {
            opened.push(options);
            return new XmppSender(new GrantedXmppSession(fakeLink(sent), permit, () => `id-${++n}`));
          },
        } as unknown as XmppBackend;
        await body({
          send: () =>
            sendMessage({
              accountId: ACCOUNT,
              to: OWNER,
              text: 'hi',
              frontend: 'cli',
              dbPath: join(dir, 'index.db'),
              configPath,
              writeLogPath: join(dir, 'write.log'),
              backend,
            }),
          sent,
          opened,
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    await it('hands the covered address to the session, which decrypts without any grant', async () => {
      await run(
        {
          grants: GRANTS,
          encryption: { [`${ACCOUNT}/${OWNER}`]: 'required' },
        },
        async ({ send, opened }) => {
          await send();
          expect(opened[0].decrypt).toBe(true);
          expect((opened[0].requireEncryption as string[]).join(' ')).toBe(OWNER);
        },
      );
    });

    await it('requires nothing of the session when the config requires nothing', async () => {
      await run({ grants: GRANTS }, async ({ send, opened }) => {
        await send();
        expect(opened[0].decrypt).toBe(true);
        expect((opened[0].requireEncryption as string[]).length).toBe(0);
      });
    });
  });
};
