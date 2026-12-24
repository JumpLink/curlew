# ADR 0028 — features that create new content belong to the person, not to the chat protocol

- **Status:** Proposed (2026-12-11). Decided by Pascal in chat; the shape below is the agreed one,
  the details are open for review.
- **Scope:** `@curlew/protocol` (a per-person capability query), `app` (composer, attach menu,
  picker), and the design notes `docs/design/contacts.md` and `docs/design/thread-capabilities.md`.
- **Amends:** [ADR 0015](0015-capabilities-per-thread.md) §2, §3 and §4.
- **Builds on:** [ADR 0001](0001-multi-protocol-messenger.md) (a backend per network),
  [ADR 0010](0010-attachments-across-protocols.md) (media on every protocol).

## Context

ADR 0015 made the open thread's protocol the only source of what the composer offers. For a merged
person that is too narrow. A contact reachable on Telegram and Signal, whose default is Signal,
cannot send a location from Curlew, because Signal has none. Telegram has one, and Curlew can reach
the person there. Telegram's live location, XMPP extensions (XEP-0080 geoloc, jingle file
transfer) and the Fediverse's stories are the same shape: one network has a feature, the person's
default network lacks it, and Curlew can talk to both.

Pascal's decision: Curlew supports the features of single protocols, and a merged contact is offered
a feature even when the default protocol lacks it. The network that can carry it carries it.

The reason ADR 0015 kept new content on the thread's protocol still holds: which network carries a
message says whose servers see it. So the carrier must stay visible, and the person must stay the one
who chooses.

## Decision

1. **Two kinds of action.**
   - **New-content actions** create something that does not exist yet: a location, a file, a voice
     note, a sticker, a story. They belong to the **person**. They are offered when **any**
     reachable network of that person supports them.
   - **Existing-message actions** address one message in its own network: reaction, edit, delete for
     everyone, read receipt. They stay bound to the message's network and are never redirected
     (ADR 0015 §4 unchanged, `PINNED_FEATURES`).

2. **A new-content feature is offered if some reachable network supports it**, where reachable means
   the existing rule of the protocol picker: a positively known target on that network, fail
   closed. `threadCapabilitiesOf` stays per thread; a new `personCapabilitiesOf(threads)` unions the
   new-content features of a person's threads.

3. **The capable network carries it.** If the current carrier supports the feature, it carries it.
   If not, the capable network carries it, chosen by the person's trust order
   (`defaultProtocolChoice`). When two capable networks exist and none is current, the attach menu
   lists the networks, and a pinned person only ever gets the pinned one (contacts rule 3).

4. **The carrier is shown at the point of action, not afterwards.** The menu entry names the network
   ("Share location · via Telegram"). The bubble keeps the borrowed-feature mark (contacts rule 2): a
   protocol badge and one divider at the seam. Nothing is sent on a switch the person has not seen.

5. **A pinned person is the exception, as before.** "Only via Signal" means a feature Signal lacks is
   absent, not borrowed.

6. **ADR 0015 §3 narrows.** The default chat protocol still decides the carrier of a new *message* and
   of every feature the default protocol itself supports. It no longer hides a feature another
   network of the person has.

7. **Agents follow the person, too.** The MCP and CLI send tools take an explicit account and address,
   so they never borrow. `messaging_capabilities` with a `conversation_id` reports per-person
   new-content features, read from the same row the window shows, so an agent sees what the window
   would offer.

## Consequences

- A new-content feature needs only one capable network to appear, so the number of entries in the
  attach menu depends on the person. Tests cover: one capable network; two; none; pinned person; a
  paused account; a capable network with no positively known target.
- A merged contact's feature may now reach a network that is not the default. The seam divider and
  the badge are therefore part of the feature, not decoration: a build without them fails the
  "borrowed feature is marked" test.
- `docs/design/contacts.md` rules 1 and 2 and `docs/design/thread-capabilities.md` ("Rules for
  callers") are reworded to name the two kinds of action and point here.
- ADR 0015's tests for "a merged contact's reaction never goes to another protocol" stay and must
  keep passing.

## Addendum: a location is never borrowed (2026-12-23)

The context above names the location as the first borrowed feature: Signal has none, so Telegram would
carry it. Built, it works the other way round. A place can be written as a link that every network takes,
so the network the person chose carries it: as a location message where there is one
(`capabilities.locations`), else as an OpenStreetMap link. Borrowing would have moved the most sensitive
content there is from an end-to-end encrypted chat to another network's servers, for a nicer bubble. §2
and §3 stay as they are for files and voice notes, which cannot be written as text.

## Open

- Whether an own-message action that creates new content on the same network, such as a quote
  reply, counts as new content. Proposal: yes, because it carries its own text.
- How a feature is shown when two capable networks give different results (an encrypted room versus
  a plain chat). Proposal: the menu groups by network and shows an encryption mark.
