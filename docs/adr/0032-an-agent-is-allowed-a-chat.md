# ADR 0032 — an agent is allowed a chat, not every address behind it

- **Status:** Accepted (2026-12-31). Implemented.
- **Scope:** `app` (what a read of a conversation requires, the daemon prompt, the "Agent access" dialog).
- **Amends:** [ADR 0026](0026-read-access-for-a-whole-group.md) §4 and §5.
- **Builds on:** [ADR 0009](0009-agent-access-per-account-and-contact.md) (rules, resolution, the prompt).
- **Asked for by:** Pascal: the contacts and chats an agent may read or write should be easier to
  pick, with their pictures, and a group should not need a rule for each of its members.

## Context

The index knows a person by all their addresses: a phone number, a mail address, an id per network.
Reading a chat required every one of them. A one-to-one chat was therefore asked about as "a group
of 4 members", and *Always* wrote four rules. A group asked per member as well, and its *Always*
opened the one-to-one chat with each of them. Attachments did not know the group, so a rule for it
did not cover them. A member without any address was passed over without a question.

The dialog asked for an address, which nobody knows by heart: a Signal chat is a UUID.

## Decision

1. **A one-to-one chat needs one rule**, for the address the chat runs under. That is the network's
   id of the chat. A Matrix chat is a room and goes by the room or by the person's address.
2. **A second account of the same person is another chat.** A rule for one does not open the other,
   also on the same network.
3. **Mail needs every mail address of the person**, since one thread can hold mail from each.
4. **`deny` reaches further than `allow`.** An explicit `read: deny` for any address of the person
   closes the chat, and a group they are in.
5. **A question about a group is about the group.** It is asked once. *For this session* and
   *Always for this group* cover the group with everyone who joins later, and open no one-to-one
   chat. The per-member *Always* is gone. A *Deny* holds for the session when somebody joins.
6. **Rules for all members still open a group.** A member with two accounts on the network needs
   both.
7. **Nobody is passed over.** A member without an address cannot have a rule, so the group's or the
   account's rule has to cover them. Otherwise the question is about the group.
8. **Messages, attachments and waiting for a reply use one check**, `requireConversationRead`.
9. **The dialog picks chats.** *Choose chats* lists people and groups with their pictures, searches
   them by name, and sets the modes of several at once. Each row says what its rules allow now. A
   whole account, or an address no chat exists with yet, stays in a dialog of its own.
10. **Writing to a group stays a rule of its own** (ADR 0026 §2). The picker writes it for the
    group's address when a mode for sending is chosen. `read: deny` on the group refuses writing to it
    whatever that rule says, because a chat an agent may write to is one it may read (ADR 0009 §1).

## Consequences

- The wire version is 13. A daemon of version 12 refuses the request, so agents are refused until it
  is restarted.
- Rules written before stay valid. Those *Always* wrote for the other addresses of a person are no
  longer needed and can be removed in the dialog.
- A group with a rule for reading and one for writing shows two rows in the dialog. Removing the
  one for reading leaves the one for writing.
