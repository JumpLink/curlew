# ADR 0022 — sending into XMPP group chats

- **Status:** Accepted (2026-12-03) — a MUC room is an ordinary send target, encrypted with OMEMO
  where the room's own configuration makes that possible and sent in the clear where it does not.
- **Scope:** `@curlew/xmpp` (`stanza.ts` gains the XEP-0045 grammar, `api.ts`/`client.ts` the four
  room methods, `granted.ts` the room resolution and the routing of all six send methods,
  `omemo-send.ts`/`omemo-session.ts` the group plan, `messages.ts` the refusals),
  `app/src/window` (`conversation-list-model.ts`, `conversation-list-store.ts`: a room gets an
  address and the composer). **No schema change, no wire change and no new capability:** a room's
  bare JID is an address like any other on the daemon's bus and in a grant target, so
  `DAEMON_WIRE_VERSION` stays 10 and `xmpp.send` is still the one capability.
- **Builds on:** [ADR 0004](0004-sending-and-writing-granted-per-capability.md) (the send path
  exists only on a handle opened with a permit, and the permit is re-checked per send),
  [ADR 0006](0006-omemo-end-to-end-encryption.md) (a peer who has OMEMO is never sent plaintext),
  [ADR 0009](0009-agent-access-per-account-and-contact.md) (an agent's send is settled before a
  connection opens), [ADR 0021](0021-pending-confirmed-and-failed-sends.md) (the `origin-id` is
  the caller's name for the send, and what the delivered row is matched by).

## Context

Curlew has read MUC rooms since the XMPP backend was written: a bookmarked room is listed, its
history comes from the room's own archive (MAM against the room as the archive), and an occupant's
message is mapped with the nick it was written under. The composer, however, said
"Sending to XMPP groups is not supported yet" and the send path had no idea rooms existed. Four
facts about XMPP decide what the answer has to look like.

**A room message is a different stanza, not a different address.** `<message type='chat'>` to a
room JID is delivered as a private message to one occupant, or bounced; `<message type='groupchat'>`
to a person is an error. Both failures are silent from the sender's side — the stanza is written to
the stream and nobody in the room sees the message. So the type cannot be guessed at the builder:
something has to *know* that the address is a room before the first stanza is built.

**A room drops a `groupchat` from a non-occupant.** There is no "send to a room you are not in".
The session has to enter the room first, which is presence — visible to the person's other
clients, which is why it cannot simply happen for every bookmark at connect.

**OMEMO in a room is OMEMO to the members, and the member list is a room setting.** A room is one
address read by many accounts, so the recipients of an encrypted room message are the real bare
JIDs of its members, every device of each. Two room settings have to hold for that list to exist
at all: `muc_nonanonymous` (occupants' real addresses are disclosed) and `muc_membersonly` (the
set of people who can read along is fixed rather than open-ended). A room without both is a room
whose readership cannot be enumerated — there is nobody to encrypt *to*.

**The nick is load-bearing in two places at once.** The join asks for a nick; the archive's copy
of our own room messages carries whatever nick the room handed out as the occupant resource, and
`isFromSelf` recognises our own message in a semi-anonymous room by comparing exactly that. A nick
that differed between the join and the mapping would make every message we sent look like a
stranger's — in a room, on the second sync, with no error anywhere.

## Decision

### 1. A room is a send target, and the stanza type is carried, never inferred

`messageType(group?)` answers `'groupchat'` or `'chat'`, and all five builders
(`chatMessage`, `reactionMessage`, `correctionMessage`, `retractionMessage`,
`encryptedChatMessage`) take an optional `group` and call it. One function rather than a ternary in
five places, because the two types are not interchangeable at the server and getting it wrong is
silent.

`group` is a parameter of `XmppLink`'s send methods, not something the client works out from the
address. The parsers and builders in `stanza.ts` stay pure: they are handed facts, they do not ask
the network. The one place that knows whether an address is a room is `GrantedXmppSession` (§3),
which is also the only place allowed to send.

### 2. The grant names the room, exactly as it names a person

A grant target is `<account>/<address>`, and a room's bare JID is an address — so
`{ "capability": "xmpp.send", "target": "me@example.org/orga@rooms.example.org" }` is the whole
mechanism. No new capability, no `xmpp.send-group`, no wildcard over a domain.

This is the point of the design, not an implementation detail: **an agent that may write to a
person may not therefore write to a room.** A room has an audience the person did not pick one by
one, so sending into it is a different decision from sending to one address, and the grant has to
be made for it specifically. The permit is still re-checked on every send by `recipient()`, before
anything is looked up and before anything leaves.

For the person's own path nothing is granted at all (ADR 0008): the window sends from the
conversation it is showing. What changed there is only that an XMPP group now *has* an address to
send to — `targetOf` answers the room's bare JID from the index's `chat_id`, and
`conversation-list-store.ts` loads `listChatRooms(db, 'xmpp')` so that id is in hand.

### 3. The room's facts are resolved once per connection, and the join is lazy

The first send to an address asks `roomInfo` (disco#info). A `null` answer means "a contact", which
is the ordinary case and not a failure. A room is then entered — `joinRoom`, which sends the join
presence and waits for the room's own presence back — and, where §4 allows it, its member list is
fetched. The three facts become a `RoomTarget` (jid, the nick the room gave us, the members or
`null`, and the reason it has none) cached in `GrantedXmppSession.rooms` for the life of the
connection.

Three round trips per typed line is not a thing to do; a room's configuration does not change
between two messages in the same conversation. A lookup that **threw** is dropped from the cache,
so a room that was unreachable once is asked again rather than refusing every later send with a
stale error.

The join happens here, at the first send, and not at connect. Two reasons, and the second is the
one that decides it: a `groupchat` from a non-occupant is dropped, so the send must be preceded by
it; and joining is presence, which the person's other clients see — curlew is not going to announce
the person as present in every bookmarked room merely because it synced.

The join presence asks for **no history** (`maxchars='0'`). What curlew shows comes from MAM; a
replay would arrive as live stanzas the index never reads, on every reconnect.

Self-detection in the join uses MUC **status code 110**, not a comparison with the nick we asked
for. 110 is the server saying "this one is you", and it is the only reliable signal: a room
resolves nick conflicts itself and may hand out a different one. `JoinedRoom.nick` is therefore the
room's answer, and that is what §5 and §6 use.

### 4. A room is encrypted for every member, or sent in the clear — never in between

`RoomInfo.nonAnonymous && RoomInfo.membersOnly` decides whether a room can be encrypted at all.
Both: without the first there is no member list to read, without the second the list is not a
list of who can read along.

- **Both hold.** `roomMembers` asks the owner, admin and member affiliation lists (XEP-0045 §9.5)
  and the union is who the message is encrypted for — `planOmemoGroupSend` → `encryptGroup`, one
  stanza with a key per device of every member plus every other device of our own account.
  Members who are offline are included: they published devices, and leaving them out would make
  the room's history unreadable for them when they come back. Occupant presence is *not* the
  recipient set for the same reason.
- **Either fails, or the room will not name its members.** The room goes plain, and the reason is
  recorded in `RoomTarget.plainOnly`. This is not a silent downgrade of an encrypted room: it is a
  room that was never encryptable, which for most people is an ordinary room.
- **Some members use OMEMO and others have none.** Refused, with the reason
  `'member-without-omemo'`. The two alternatives are leaving someone out of a message the person
  believes everyone got, and sending the room's traffic in the clear because one person's client
  is old. Neither is a choice to make quietly on the person's behalf. The same rule already
  governs 1:1 (ADR 0006 §7); `planFor` is now shared by both so there is one policy, not two.
- **A room with no member but this account.** Null — nobody to encrypt to, and the message is for
  the archive.

`encryption: "required"` is the one case where a plain-only room refuses instead of sending, which
is why `GrantedOmemo` gained `requires(jid)`: someone who asked never to send in the clear must be
told, naming the room setting an owner would have to change, rather than have the room quietly
treated as the ordinary unencrypted room it is for everybody else.

A reaction, a correction and a retraction still refuse in an encrypted chat, room or 1:1 — XEP-0444
and XEP-0308 have no payload to encrypt, and putting the emoji or the new text in the clear next to
messages that are not is worse than not offering it.

### 5. The default nick is derived in exactly one place

`defaultNick(jid)` — the local part of the bare JID — is used by the join when no bookmark names a
nick, **and** by `listChats` as the `selfNick` of a bookmark without one. One function, because the
two have to agree: §6 depends on it.

### 6. Our own message coming back needs nothing new

A room reflects every message to every occupant, and the room's archive keeps it. Both arrive as
our own message, and both are already handled:

- `isFromSelf` compares `occupantJid` when the room discloses it, and otherwise the occupant
  resource against `selfNick` — which §5 makes the nick the join actually used.
- The pending bubble is matched by the `origin-id` the caller chose (ADR 0021 §2), which a room
  message carries like any other, and `referenceKeys` already prefers the room's stanza-id in a
  group — the id other messages in a room point at.

So reflection and MAM are the same echo this code has handled since rooms were readable. The one
thing that had to change is in §7.

### 7. A room message carries the origin-id and the store hint, and nothing else

`chatEnvelope(id, group)` drops the delivery receipt request (XEP-0184) and `markable` (XEP-0333)
for a room. Both are 1:1 mechanisms: in a room they ask *every occupant* to answer, one stanza per
occupant, for a message whose arrival the room's own reflection already proves. What stays is the
`origin-id` (which is what the send is matched by) and the `store` hint (so the room's archive
keeps it).

`ReplyRef.author` became `string | null` for the same kind of reason. XEP-0461 wants the **occupant**
JID of the person being answered, which is known only for our own messages — the room told us our
nick on the way in. For somebody else's message the index holds the id but not the nick, so the
`to` attribute is left out rather than filled with the room's own address, which would claim the
room said it. It is a SHOULD, and every client that renders replies resolves them by id.

### 8. The composer blocks on Matrix encryption, not on XMPP encryption

`composerBlock`'s "Encrypted rooms are not supported yet" is now Matrix-only. There it is right:
curlew cannot encrypt a Matrix room and a cleartext message would defeat what the room's members
chose. For an XMPP room `room.encrypted` is a fact about the room that curlew *acts on* — it
encrypts where §4 allows and sends plain where it does not — so it is not a reason to take the
composer away.

The XMPP group line became "This XMPP room is not ready to send to yet", for the one case left: a
room listed from a bookmark that the index has no chat row for yet, so there is no address to send
to until the next sync.

### 9. Out of scope

- **Joining, creating, configuring or leaving a room from the UI.** `leaveRoom` exists on the link
  because the join does, not because anything calls it yet.
- **Inviting, kicking, affiliation changes, the subject.** Reading the affiliation lists is a read.
- **Making a room encryptable.** When a room is not non-anonymous and members-only, curlew says so
  and names the setting; it does not reconfigure somebody else's room.
- **MUC private messages** (a `chat` to `room/nick`): a different target shape, and `recipient()`
  still refuses an address with a resource.
- **The XMPP half of #448 is this; the other backends' group sends are their own work.**

## Consequences

An XMPP room is a send target with the same shape as a person: one grant, one permit check, one
`MessageSender`, the same pending bubble, the same write log. Nothing in the app above
`@curlew/xmpp` learned what a MUC is — `targetOf` learned that an XMPP group *has* an address, and
that is the whole app-side change.

In a non-anonymous members-only room, curlew encrypts to every member's every device with the same
code and the same refusals as a 1:1 chat. In any other room it sends plain, and someone whose
config says never to send in the clear is told which room setting stands in the way instead of
having it done anyway.

The costs are stated rather than hidden. The first send into a room pays disco#info, a join and up
to three affiliation queries; everything after it in that connection pays nothing. The member list
is read once per connection, so somebody added to the room mid-connection is not encrypted to until
the next one — a reconnect, which is frequent, and the alternative is three round trips per line.
A room that refuses to disclose its members to a non-admin is treated as plain even when it is
configured to be encryptable: curlew cannot encrypt to a list it is not given, and it says so.
