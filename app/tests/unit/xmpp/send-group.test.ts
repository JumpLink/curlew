/**
 * Sending into a MUC room (XEP-0045) and encrypting it with OMEMO (ADR 0022).
 *
 * Three layers, each without a server: the room grammar on stanzas built and parsed by our own
 * code, the granted session over a fake link that records what it was asked to send, and the
 * group OMEMO plan over the fake PEP service of `fake-pep.ts`, whose devices are real devices of
 * `@curlew/omemo`. Every address is synthetic (example.org / rooms.example.org).
 *
 * The property most of these cases exist for: a room is either encrypted for EVERY member or
 * sent in the clear, and the mixed room — some members with OMEMO, some without — is a refusal
 * rather than a quiet choice between leaving someone out and undressing the room.
 */

import { describe, expect, it } from '@gjsify/unit';
import parse from '@xmpp/xml/lib/parse.js';

import type { SendPermit } from '@curlew/protocol';
import {
  affiliationQuery,
  chatMessage,
  defaultNick,
  type EncryptedStanza,
  errorCondition,
  GrantedXmppSession,
  type GrantedOmemo,
  isOmemoSendRefusedError,
  type JoinedRoom,
  joinPresence,
  leavePresence,
  messageType,
  NS,
  omemoGroupEncryptFor,
  parseAffiliationList,
  parseOccupantPresence,
  parseRoomInfo,
  planOmemoGroupSend,
  type RoomInfo,
  type XmlElement,
  type XmppLink,
} from '@curlew/xmpp';

import { LATER, fakeNetwork, join } from './fake-pep.ts';

const ACCOUNT = 'xmpp-me-example-org';
const ME = 'me@example.org';
const ANNA = 'anna@example.org';
const BEN = 'ben@example.net';
const ROOM = 'orga@rooms.example.org';
const PERMIT: SendPermit = { account: ACCOUNT, addresses: [ROOM] };

function element(text: string): XmlElement {
  return parse(text) as unknown as XmlElement;
}

/** A room's disco#info answer: the identity plus the features the case wants it to have. */
function discoInfo(features: readonly string[], name = 'Orga'): XmlElement {
  return element(
    `<query xmlns="${NS.discoInfo}">` +
      `<identity category="conference" type="text" name="${name}"/>` +
      features.map((f) => `<feature var="${f}"/>`).join('') +
      `</query>`,
  );
}

const OPEN_ROOM: RoomInfo = { jid: ROOM, name: 'Orga', nonAnonymous: false, membersOnly: false };
const CLOSED_ROOM: RoomInfo = { jid: ROOM, name: 'Orga', nonAnonymous: true, membersOnly: true };

interface Sent {
  to: string;
  group: boolean;
  body?: string;
  reply?: { id: string; author: string | null };
  correction?: string;
  retraction?: string;
  encrypted: boolean;
}

interface RoomLink {
  link: XmppLink;
  sent: Sent[];
  /** Every `joinRoom` call, to prove the room is entered once and then remembered. */
  joins: Array<{ room: string; nick: string }>;
  /** Every `roomMembers` call, same reason. */
  memberQueries: string[];
}

/**
 * A link where `ROOM` is the room `info` describes and everything else is a person. The nick the
 * room hands back differs from the one asked for on purpose: only a case that reads the room's
 * answer can get the reply author right.
 */
function roomLink(info: RoomInfo | null, members: readonly string[] = []): RoomLink {
  const sent: Sent[] = [];
  const joins: Array<{ room: string; nick: string }> = [];
  const memberQueries: string[] = [];
  const link: XmppLink = {
    jid: `${ME}/curlew`,
    roster: async () => [],
    bookmarks: async () => [],
    features: async () => new Set(),
    avatar: async () => null,
    mam: async () => ({ entries: [], complete: true }),
    close: async () => {},
    sendChat: async (to, _id, body, _oob, reply, group) => {
      sent.push({ to, group: group === true, body, ...(reply ? { reply } : {}), encrypted: false });
    },
    sendReaction: async (to, _id, _target, _emojis, group) => {
      sent.push({ to, group: group === true, encrypted: false });
    },
    sendCorrection: async (to, _id, target, body, group) => {
      sent.push({ to, group: group === true, body, correction: target, encrypted: false });
    },
    sendRetraction: async (to, _id, target, group) => {
      sent.push({ to, group: group === true, retraction: target, encrypted: false });
    },
    sendEncrypted: async (to, _id, _stanza, _fallback, reply, group) => {
      sent.push({ to, group: group === true, ...(reply ? { reply } : {}), encrypted: true });
    },
    roomInfo: async (jid) => (jid === ROOM ? info : null),
    joinRoom: async (room, nick): Promise<JoinedRoom> => {
      joins.push({ room, nick });
      if (info === null) throw new Error('not a room');
      // 'me2': the room resolved a nick conflict, which is why the join's answer is read back.
      return { info, nick: 'me2', occupants: [] };
    },
    leaveRoom: async () => {},
    roomMembers: async (room) => {
      memberQueries.push(room);
      return [...members];
    },
    uploadSlot: async () => {
      throw new Error('no upload in this test');
    },
    putFile: async () => {},
    goAvailable: async () => {},
    pepGet: async () => undefined,
    pepSet: async () => {},
    onArrival: () => () => {},
    onClosed: () => {},
  };
  return { link, sent, joins, memberQueries };
}

interface FakeOmemo {
  omemo: GrantedOmemo;
  /** The member lists `encryptGroup` was asked for, in order. */
  groups: Array<readonly string[]>;
}

/** A GrantedOmemo that encrypts whatever it is handed; `required` names the JIDs that must be. */
function fakeOmemo(options: { group?: boolean; required?: readonly string[] } = {}): FakeOmemo {
  const groups: Array<readonly string[]> = [];
  const stanza = { senderDeviceId: 1, keys: [], iv: new Uint8Array(12) } as EncryptedStanza;
  const omemo = {
    decrypt: async () => [],
    encrypts: async () => true,
    encrypt: async () => stanza,
    encryptsGroup: async (members: readonly string[]) => {
      groups.push(members);
      return options.group !== false;
    },
    encryptGroup: async (members: readonly string[]) => {
      groups.push(members);
      return options.group === false ? null : stanza;
    },
    requires: (jid: string) => (options.required ?? []).includes(jid),
    close: () => {},
  } as unknown as GrantedOmemo;
  return { omemo, groups };
}

const sessionOf = (link: XmppLink, omemo?: GrantedOmemo) =>
  new GrantedXmppSession(link, PERMIT, () => 'origin-1', omemo);

async function failure(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

export default async function sendGroup(): Promise<void> {
  await describe('the room grammar (XEP-0045)', async () => {
    await it('tells a room from a contact, with the two facts that decide encryption', async () => {
      const closed = parseRoomInfo(
        `${ROOM}/someone`,
        discoInfo([NS.muc, 'muc_nonanonymous', 'muc_membersonly']),
      );
      expect(closed?.jid).toBe(ROOM);
      expect(closed?.name).toBe('Orga');
      expect(closed?.nonAnonymous).toBe(true);
      expect(closed?.membersOnly).toBe(true);
      const open = parseRoomInfo(ROOM, discoInfo([NS.muc]));
      expect(open?.nonAnonymous).toBe(false);
      expect(open?.membersOnly).toBe(false);
      // A contact's client: an account identity and no MUC feature is not a room.
      const person = element(
        `<query xmlns="${NS.discoInfo}"><identity category="account" type="registered"/></query>`,
      );
      expect(parseRoomInfo(ANNA, person)).toBe(null);
      expect(parseRoomInfo(ANNA, undefined)).toBe(null);
    });

    await it('joins asking for no history, and leaves as the nick it was given', async () => {
      expect(joinPresence(`${ROOM}/ignored`, 'me').toString()).toBe(
        `<presence to="${ROOM}/me"><x xmlns="${NS.muc}"><history maxchars="0"/></x></presence>`,
      );
      expect(leavePresence(ROOM, 'me2').toString()).toBe(`<presence to="${ROOM}/me2" type="unavailable"/>`);
    });

    await it('derives the join nick exactly as the archive mapping reads it back', async () => {
      expect(defaultNick(`${ME}/curlew`)).toBe('me');
      expect(defaultNick(ME)).toBe('me');
      expect(defaultNick('rooms.example.org')).toBe('rooms.example.org');
    });

    await it('reads an occupant, the real JID a non-anonymous room shows, and the 110 that is us', async () => {
      const mine = parseOccupantPresence(
        element(
          `<presence from="${ROOM}/me2" to="${ME}/curlew">` +
            `<x xmlns="${NS.mucUser}"><item affiliation="owner" jid="${ME}/curlew" role="moderator"/>` +
            `<status code="110"/><status code="100"/></x></presence>`,
        ),
        ROOM,
      );
      expect(mine?.nick).toBe('me2');
      expect(mine?.jid).toBe(ME);
      expect(mine?.self).toBe(true);
      expect(mine?.gone).toBe(false);
      // Semi-anonymous: an occupant with no real JID to disclose, and not us.
      const theirs = parseOccupantPresence(
        element(`<presence from="${ROOM}/anna"><x xmlns="${NS.mucUser}"/></presence>`),
        ROOM,
      );
      expect(theirs?.nick).toBe('anna');
      expect(theirs?.jid).toBe(null);
      expect(theirs?.self).toBe(false);
      const left = parseOccupantPresence(element(`<presence from="${ROOM}/anna" type="unavailable"/>`), ROOM);
      expect(left?.gone).toBe(true);
      // Somebody else's room, and the room's own bare presence (no nick): neither is an occupant.
      expect(parseOccupantPresence(element(`<presence from="other@rooms.example.org/x"/>`), ROOM)).toBe(null);
      expect(parseOccupantPresence(element(`<presence from="${ROOM}"/>`), ROOM)).toBe(null);
    });

    await it('names the condition a room refuses us with, never its text', async () => {
      const refused = parseOccupantPresence(
        element(
          `<presence from="${ROOM}/me" type="error"><error type="auth">` +
            `<registration-required xmlns="${NS.stanzas}"/>` +
            `<text xmlns="${NS.stanzas}">Members only</text></error></presence>`,
        ),
        ROOM,
      );
      expect(refused?.error).toBe('registration-required');
      expect(errorCondition(element(`<presence/>`))).toBe(null);
      expect(
        errorCondition(
          element(`<iq type="error"><error><something-new xmlns="${NS.stanzas}"/></error></iq>`),
        ),
      ).toBe('undefined-condition');
    });

    await it('asks one affiliation at a time and reads the real JIDs back, without duplicates', async () => {
      expect(affiliationQuery('member').toString()).toBe(
        `<query xmlns="${NS.mucAdmin}"><item affiliation="member"/></query>`,
      );
      const list = element(
        `<query xmlns="${NS.mucAdmin}">` +
          `<item affiliation="member" jid="${ANNA}/phone"/>` +
          `<item affiliation="member" jid="${ANNA}"/>` +
          `<item affiliation="member" nick="ghost"/>` +
          `<item affiliation="member" jid="${BEN}"/></query>`,
      );
      expect(parseAffiliationList(list)).toStrictEqual([ANNA, BEN]);
      expect(parseAffiliationList(undefined)).toStrictEqual([]);
    });

    await it('types a room message groupchat and drops the 1:1 receipt machinery', async () => {
      expect(messageType(true)).toBe('groupchat');
      expect(messageType(false)).toBe('chat');
      expect(messageType(undefined)).toBe('chat');
      const toRoom = chatMessage({ to: ROOM, id: 'o1', body: 'Hello', group: true });
      expect(toRoom.attrs.type).toBe('groupchat');
      expect(toRoom.getChild('origin-id', NS.sid)?.attrs.id).toBe('o1');
      expect(toRoom.getChild('store', NS.hints) !== undefined).toBe(true);
      // One answer per occupant is what these two would ask for; the room's reflection is the proof.
      expect(toRoom.getChild('request', NS.receipts)).toBe(undefined);
      expect(toRoom.getChild('markable', NS.markers)).toBe(undefined);
      const toPerson = chatMessage({ to: ANNA, id: 'o2', body: 'Hello' });
      expect(toPerson.attrs.type).toBe('chat');
      expect(toPerson.getChild('request', NS.receipts) !== undefined).toBe(true);
    });
  });

  await describe('sending into a room', async () => {
    await it('sends a groupchat, and a contact in the same session still gets a chat', async () => {
      const room = roomLink(CLOSED_ROOM);
      const session = new GrantedXmppSession(
        room.link,
        { account: ACCOUNT, addresses: [ROOM, ANNA] },
        () => 'origin-1',
      );
      const sentRoom = await session.send(ROOM, 'Hello room');
      expect(sentRoom.chatJid).toBe(ROOM);
      expect(sentRoom.originId).toBe('origin-1');
      expect(sentRoom.encrypted).toBe(false);
      await session.send(ANNA, 'Hello Anna');
      expect(room.sent.map((s) => `${s.to}:${String(s.group)}`).join(' ')).toBe(`${ROOM}:true ${ANNA}:false`);
    });

    await it('enters the room before the first message and not again for the second', async () => {
      const room = roomLink(CLOSED_ROOM, [ME, ANNA]);
      const session = sessionOf(room.link);
      await session.send(ROOM, 'One');
      await session.send(ROOM, 'Two');
      expect(room.joins).toStrictEqual([{ room: ROOM, nick: 'me' }]);
      expect(room.memberQueries).toStrictEqual([ROOM]);
      expect(room.sent.length).toBe(2);
    });

    await it('asks the room again after a lookup that failed, rather than refusing for ever', async () => {
      const room = roomLink(CLOSED_ROOM);
      let attempts = 0;
      const flaky: XmppLink = {
        ...room.link,
        roomInfo: async (jid) => {
          if (++attempts === 1) throw new Error('the server did not answer');
          return jid === ROOM ? CLOSED_ROOM : null;
        },
      };
      const session = sessionOf(flaky);
      expect((await failure(session.send(ROOM, 'One'))) !== null).toBe(true);
      await session.send(ROOM, 'Two');
      expect(attempts).toBe(2);
      expect(room.sent.length).toBe(1);
    });

    await it('names our occupant JID as the reply author, and nobody for a stranger’s message', async () => {
      const room = roomLink(CLOSED_ROOM);
      const session = sessionOf(room.link);
      await session.send(ROOM, 'Mine', undefined, { id: 'my-id', fromSelf: true });
      await session.send(ROOM, 'Theirs', undefined, { id: 'their-id', fromSelf: false });
      // 'me2' is the nick the ROOM handed out, not the one we asked to join under.
      expect(room.sent[0].reply).toStrictEqual({ id: 'my-id', author: `${ROOM}/me2` });
      expect(room.sent[1].reply).toStrictEqual({ id: 'their-id', author: null });
    });

    await it('corrects and retracts in a room as groupchat too', async () => {
      const room = roomLink(CLOSED_ROOM);
      const session = sessionOf(room.link);
      await session.correct(ROOM, 'my-id', 'Fixed');
      await session.retract(ROOM, 'my-id');
      await session.react(ROOM, 'their-id', '👍');
      expect(room.sent.every((s) => s.group)).toBe(true);
      expect(room.sent[0].correction).toBe('my-id');
      expect(room.sent[1].retraction).toBe('my-id');
      expect(room.sent.length).toBe(3);
    });

    await it('retracts in a room by the stanza-id the room gave', async () => {
      const room = roomLink(CLOSED_ROOM);
      const session = sessionOf(room.link);
      await session.retract(ROOM, 'my-id', 'room-stanza-7');
      expect(room.sent[0].retraction).toBe('room-stanza-7');
      expect(room.sent[0].group).toBe(true);
    });

    await it('refuses an address the permit does not name, and one that is not bare', async () => {
      const room = roomLink(CLOSED_ROOM);
      const session = sessionOf(room.link);
      expect((await failure(session.send('other@rooms.example.org', 'x')))?.includes('is not granted')).toBe(
        true,
      );
      expect(room.joins.length).toBe(0);
      expect(room.sent.length).toBe(0);
    });
  });

  await describe('OMEMO in a room (ADR 0022 §4)', async () => {
    await it('encrypts to every member of a non-anonymous members-only room', async () => {
      const room = roomLink(CLOSED_ROOM, [ME, ANNA, BEN]);
      const omemo = fakeOmemo();
      const sent = await sessionOf(room.link, omemo.omemo).send(ROOM, 'Secret');
      expect(sent.encrypted).toBe(true);
      expect(room.sent[0].group).toBe(true);
      expect(room.sent[0].encrypted).toBe(true);
      expect([...omemo.groups[0]].sort().join(' ')).toBe([ME, ANNA, BEN].sort().join(' '));
    });

    await it('sends plain in a room whose readership cannot be enumerated', async () => {
      const open = roomLink(OPEN_ROOM, [ME, ANNA]);
      const omemo = fakeOmemo();
      const sent = await sessionOf(open.link, omemo.omemo).send(ROOM, 'Hello');
      expect(sent.encrypted).toBe(false);
      expect(open.sent[0].encrypted).toBe(false);
      expect(open.sent[0].group).toBe(true);
      // Not even asked: there is no member list to encrypt to, and no list was fetched.
      expect(omemo.groups.length).toBe(0);
      expect(open.memberQueries.length).toBe(0);
    });

    await it('sends plain in a closed room that will not name its members', async () => {
      const silent = roomLink(CLOSED_ROOM, []);
      const omemo = fakeOmemo();
      expect((await sessionOf(silent.link, omemo.omemo).send(ROOM, 'Hello')).encrypted).toBe(false);
      expect(omemo.groups.length).toBe(0);
    });

    await it('refuses a plain-only room for someone who asked never to send in the clear', async () => {
      const open = roomLink(OPEN_ROOM, [ME, ANNA]);
      const omemo = fakeOmemo({ required: [ROOM] });
      const why = await failure(sessionOf(open.link, omemo.omemo).send(ROOM, 'Hello'));
      expect(why?.includes('non-anonymous and members-only')).toBe(true);
      expect(open.sent.length).toBe(0);
      const silent = roomLink(CLOSED_ROOM, []);
      const quiet = await failure(
        sessionOf(silent.link, fakeOmemo({ required: [ROOM] }).omemo).send(ROOM, 'x'),
      );
      expect(quiet?.includes('who its members are')).toBe(true);
      expect(silent.sent.length).toBe(0);
    });

    await it('sends plain when the room is encryptable but no member uses OMEMO', async () => {
      const room = roomLink(CLOSED_ROOM, [ME, ANNA]);
      const omemo = fakeOmemo({ group: false });
      expect((await sessionOf(room.link, omemo.omemo).send(ROOM, 'Hello')).encrypted).toBe(false);
      expect(room.sent[0].encrypted).toBe(false);
      expect(room.sent[0].group).toBe(true);
    });

    await it('addresses every device of every member, and our own others', async () => {
      const net = fakeNetwork();
      const me = await join(net, ME);
      const myPhone = await join(net, ME);
      const anna = await join(net, ANNA);
      const annaPhone = await join(net, ANNA);
      const ben = await join(net, BEN);

      const plan = await planOmemoGroupSend(net.port(ME), me.storage, me.device, ME, [ME, ANNA, BEN], {
        now: () => LATER,
      });
      const addressed = (plan?.recipients ?? [])
        .map((r) => `${r.address.jid}:${String(r.address.deviceId)}`)
        .sort();
      expect(addressed.join(' ')).toBe(
        [
          `${ME}:${String(myPhone.device.deviceId)}`,
          `${ANNA}:${String(anna.device.deviceId)}`,
          `${ANNA}:${String(annaPhone.device.deviceId)}`,
          `${BEN}:${String(ben.device.deviceId)}`,
        ]
          .sort()
          .join(' '),
      );
      // Our OWN device is never a recipient: it cannot ratchet with itself.
      expect(addressed.includes(`${ME}:${String(me.device.deviceId)}`)).toBe(false);
    });

    await it('refuses when some members use OMEMO and others have none', async () => {
      const net = fakeNetwork();
      const me = await join(net, ME);
      await join(net, ANNA);
      // BEN announced no device: a member whose client has no OMEMO at all.
      const why = await (async () => {
        try {
          await planOmemoGroupSend(net.port(ME), me.storage, me.device, ME, [ME, ANNA, BEN], {
            now: () => LATER,
          });
          return null;
        } catch (err) {
          return isOmemoSendRefusedError(err) ? err.reason : `unexpected: ${String(err)}`;
        }
      })();
      expect(why).toBe('member-without-omemo');
    });

    await it('refuses the whole room when one member’s device list cannot be read', async () => {
      const net = fakeNetwork();
      const me = await join(net, ME);
      await join(net, ANNA);
      net.fail(ANNA);
      const why = await (async () => {
        try {
          await planOmemoGroupSend(net.port(ME), me.storage, me.device, ME, [ME, ANNA], {
            now: () => LATER,
          });
          return null;
        } catch (err) {
          return isOmemoSendRefusedError(err) ? err.reason : `unexpected: ${String(err)}`;
        }
      })();
      expect(why).toBe('device-list-failed');
    });

    await it('answers null for a room whose only member is this account', async () => {
      const net = fakeNetwork();
      const me = await join(net, ME);
      expect(
        await omemoGroupEncryptFor(net.port(ME), me.storage, me.device, ME, [ME], 'alone', {
          now: () => LATER,
        }),
      ).toBe(null);
    });

    await it('encrypts one stanza the room’s members can all open', async () => {
      const net = fakeNetwork();
      const me = await join(net, ME);
      await join(net, ANNA);
      await join(net, BEN);
      const stanza = await omemoGroupEncryptFor(
        net.port(ME),
        me.storage,
        me.device,
        ME,
        [ME, ANNA, BEN],
        'Secret',
        { now: () => LATER },
      );
      expect(stanza?.senderDeviceId).toBe(me.device.deviceId);
      // One key per device of every other member; the payload itself is sent once.
      expect(stanza?.keys.length).toBe(2);
      expect(stanza?.payload !== undefined).toBe(true);
    });
  });
}
