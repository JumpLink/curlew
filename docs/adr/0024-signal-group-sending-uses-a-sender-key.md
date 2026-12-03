# ADR 0024 — a Signal group send is one sealed envelope on a sender key

- **Status:** Accepted (2026-12-03). Implements issue
  [#448](https://github.com/JumpLink/curlew/issues/448) for Signal. **Not yet verified against a
  real Signal group** — everything below is measured against libsignal's own server operations in
  a synthetic world, which is a strong statement about the cryptography and a weak one about the
  chat server's acceptance.
- **Scope:** `@curlew/signal` (a new `group-send.ts`, the send path, the guard, the group read, the
  session file's namespaces, the net channels, the manifest comment), `app` (the conversation list:
  a Signal group row gets a target). **No schema change, no store change, no daemon wire change**
  (`DAEMON_WIRE_VERSION` stays 10): a group target is a `to` string like any other, and the send
  reply already carries what the window needs.
- **Builds on:** [ADR 0004](0004-sending-and-writing-granted-per-capability.md) (one gate per
  permit; amendment 2026-10-30, signal — which refused groups and which this supersedes on that
  one point), [ADR 0008](0008-grants-restrict-agents-not-the-person.md) (a grant restricts the
  agent, not the person), [ADR 0021](0021-pending-confirmed-and-failed-sends.md) (the outgoing
  bubble and its echo matching), `docs/design/signal-groups.md` (the group read this reuses).

## Context

Signal is the last chat backend whose composer is dead in a group. The amendment of 2026-10-30
refused `group:<id>` with one sentence — "a group message needs the member list and the group's
credentials from Signal's storage service, which curlew does not sync". Since #211 that sentence is
no longer true: `GroupNames` performs exactly that read to name a group, behind the `groups` gate,
and a received group message is already mapped to a `group:<base64 id>` chat.

What is still missing is everything on the sending side, and it is not a variation of the 1:1 path.
A Signal group message is **not** a message per recipient:

- it is one ciphertext on a **sender key** — a chain of this device's own, identified by a
  distribution id — handed to each member device once in a `SenderKeyDistributionMessage` (SKDM);
- it is delivered to every device at once as a **multi-recipient sealed-sender envelope**, on an
  **unauthenticated** connection, which means it needs a delivery **sender certificate** (nothing
  in curlew fetched one before);
- and that unauthenticated request needs its own proof that the sender is in a group with every
  recipient.

Each of those four is a decision, not an implementation detail.

## Decision

### 1. `signal.send`'s target may be a group, and only a grant can make it one

A group grant's target is `<account>/group:<base64 id>` — the chat id exactly as the index and
`conversations_list` show it, the same string the receive path mints in `map.ts`. There is nothing
to normalize: it is not a service id, so `normalizeServiceId` leaves it alone and the grant target
and the permit address are the same bytes.

A permit that names no group **cannot reach a group at all**: the sender is then constructed
without its group half (`SignalGroupSendSession` is absent) and `group:<id>` is refused for want of
it, on top of the permit check. That is deliberate belt and braces — an agent gets group sending
only where the person granted that group by name.

### 2. The gate widens to the members, from the group service's answer and nothing else

A grant can name the group; it cannot name the members' ACIs, because they are what the group
service answers. So `GroupMembers` starts from the permit's group targets and holds an empty
admitted set. `admit(group, members)` refuses a group no permit names, and the only caller passes
the list that came back from `GET /v2/groups` for that group's own presentation. The object is
shared between the connection's `sendFetch` and the sender, so the widening that happens during a
send widens exactly one gate, which closes with the sender.

The sealed-sender certificate (`GET /v1/certificate/delivery`) is allowed only when the permit
names a group — a 1:1 sender cannot fetch one, because a 1:1 send does not use sealed sender.

### 3. Sealed sender for groups, not for 1:1

A multi-recipient envelope is unidentified by construction; there is no authenticated form of it.
So curlew now fetches and caches a delivery certificate (in the session file, `signal.sendercert`,
replaced an hour before it expires). 1:1 sending stays as it was: the socket is authenticated
anyway, so sealing it would hide nothing and add a failure mode. The 2026-10-30 note "sealed sender
is not used" holds for direct chats and is superseded for groups.

### 4. The authorisation is a group-send endorsement, not an unidentified-access key

The chat server accepts a multi-recipient PUT with either proof. The older one is each recipient's
unidentified-access key, derived from their **profile key** — which curlew does not sync, and
syncing profiles for the sake of a send would be a much larger change than this one.

The modern one is a **group-send endorsement**: the group service issues one per member alongside
the group itself (`GroupResponse` field 2, next to the `Group` in field 1), and the combined
"everyone but me" endorsement becomes a `Group-Send-Token` header. So it costs **no extra request**
— the read that names a group is the read that authorises the send, asked for its member list too
(`GroupNames.membershipOf`). Where a server issues none, the send is refused with that reason
rather than falling back to a profile fetch curlew does not do.

The member **order** is load-bearing: endorsements come back in the order the group listed its
members, and reading them in another order fails verification. `membershipOf` therefore preserves
that order and says so.

### 5. The multi-recipient PUT leaves on its own connection with a one-request gate

It carries no credentials at all — that is the point — so it may not be the send channel: a leak
there would be a request made as nobody. `multiRecipientChannel` opens an unauthenticated chat
connection behind `multiRecipientFetch`, whose allowlist is one path with its full query shape, and
closes again after the request.

### 6. The chain rotates when somebody left, never when somebody joined

One distribution id per group lives in the session file (`signal.groupsender`) with the member list
it was created for and the devices that already hold it. A member who **left** still holds the
chain key, so every later message on it would be readable to them: the chain is thrown away and a
fresh one distributed. Somebody **joining** changes nothing about the messages already sent, so
they are handed the current chain.

Distribution is strictly before the send: the SKDM goes out as an ordinary 1:1 message
(`Content.senderKeyDistributionMessage`, content hint `Implicit` — plumbing, not something to show)
to every member device that does not hold the chain. A failure there means nothing was sent to
anybody, which is what the caller is told. A 409/410 correction re-distributes, because a device
that appeared since holds no sender key.

### 7. A group message carries its group context in every copy

`DataMessage.groupV2` (field 15: master key and revision) is written into the `DataMessage` before
the edit wrapper and the transcript serialise it, so the recipient's copy, an `EditMessage`, a
reaction, a delete and the `SyncMessage.Sent` transcript all say which group they belong to. The
transcript names **no** `destinationServiceId`: the group context is what says where the message
went, and a destination next to it would read as a second, direct chat.

That makes the echo story ADR 0021's, unchanged: the transcript comes back through the receive
path, is mapped to the same `group:<id>` chat and matched as the message's own echo.

### 8. The master key is remembered, and that is the one thing that can refuse a send

Everything about a group is derived from its master key, and the chat id is a one-way function of
it. So a group message's key is stored (`signal.groupkey`) as the receiver processes it, inside the
receiver's fence. A group curlew has **never received a message in** therefore cannot be sent into,
and says so. That is a real limitation and the honest one: the alternative is asking Signal's
storage service for a group curlew cannot name.

Equally refused, each with its own sentence: a group whose read answers 403 (this account left), a
group that lists nobody but this account, a server that issued no endorsements, and a device
mismatch the server repeats more than three times.

### 9. The list shows the composer, the send path says why not

`targetOf` answers a Signal group's chat id, like Matrix and Telegram, and the "Sending to Signal
groups is not supported yet" line is gone. A group row with no chat row in the index has no target
and no reason line: the send path owns the reason, because only it knows whether the key is there.

## Consequences

Curlew can write into a Signal group: text, attachments, a voice note, a quoted reply, an edit, a
delete and a reaction — the 1:1 feature set, through the same `SignalSender`, because only the
transport under `transmit` differs.

The cost is a second send machinery in the package: sender-key state, a certificate, an
endorsement, a second connection and a second gate. It is kept in one file (`group-send.ts`) with
one entry point, so the 1:1 path reads as it did.

Two things are deliberately not done. Curlew still does not **change** a group (no join, no leave,
no title, no member edit) — the `groups` gate stays read-only for the group service. And it still
does not sync profile keys, so the older authorisation path remains unavailable; a server that
stops issuing endorsements would stop group sending rather than degrade it.

What is untested: a real Signal group. The fake group service in
`app/tests/unit/signal/group-send.test.ts` issues real endorsements with libsignal's server
operations and really verifies the token, and the fake chat server really decrypts the
multi-recipient envelope per device — but Signal's own server has not seen one of these requests.
The first live send is the acceptance test, and until it has run this ADR is accepted on the
cryptography, not on the wire.
