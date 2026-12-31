# ADR 0026 — read access can be granted for a whole group

- **Status:** Accepted (2026-12-09). Implemented. §4 and §5 amended by
  [ADR 0032](0032-an-agent-is-allowed-a-chat.md): a group is asked about as a group, never per member.
- **Scope:** `app` (the policy core, config, enforcement, the daemon prompt, the GTK "agent access" page).
- **Builds on:** [ADR 0009](0009-agent-access-per-account-and-contact.md) (rules, resolution, the prompt),
  [ADR 0008](0008-grants-restrict-agents-not-the-person.md) (grants restrict agents, not the person).
- **Asked for by:** issue #557 — a group the person trusts as a whole should be one decision.

## Context

ADR 0009 rules name an account or one account/contact pair. A group of N members needed N read
rules, and a member who joined later was asked about again. Reading a group asks once per read
(issue #556), but "Always" still had to write one rule per member.

## Decision

1. **A conversation rule.** `{ "account": "<id>", "conversation": "<conversation id>", "read": "allow" }`.
   It covers the message bodies of that one conversation for every current and future member,
   whoever wrote them. The id is the conversation id the index uses (`conversations list`).
2. **Read only.** A conversation rule may not carry `write`, and may not name a `contact`; both are
   config errors. Allowing reads of a group never allows sending to it (ADR 0004, ADR 0009 §1).
3. **No reach into 1:1 chats.** The rule matches on the conversation only. A direct chat with a
   member is another conversation and resolves by the member's own rules, then asks.
4. **Resolution.** For a group read, `requireParticipantsRead` consults the conversation rule first:
   - a member's explicit `read: deny` beats the group `allow` (the more specific, stricter rule wins);
   - otherwise `allow` passes without a prompt, and `deny` refuses without one;
   - `ask` or no rule falls back to the per-member rules and the single group prompt (#556).
5. **The prompt offers the scope.** The group prompt has *Always for this group* next to *Always*
   (per member). It writes the conversation rule, and the text says it also covers members who join
   later but not their one-to-one chats. Once and session answers stay per member.
6. **Ids that change never widen.** A re-created group has a new id, so the rule stops matching and
   the per-member path asks again.
7. **Migration.** `conversation` is an optional new key. Configs written before this load unchanged;
   one rule per scope still holds, and the scope is now account, account/contact or
   account/conversation. A config with a conversation rule is not understood by an older curlew,
   which rejects the unknown key.
8. **Settings.** The agent access page lists conversation rules under their account as
   "Group: <title>" (the title comes from the index, the id without one), shows read only, and the
   trash button revokes them.

## Consequences

- Only chat groups (`kind: group`) offer the scope; mail threads keep the per-contact rules.
- The wire version moved to 11 with the group prompt of #556; this ADR adds the optional
  `conversation` field to that request.

## References

- [ADR 0009](0009-agent-access-per-account-and-contact.md), [ADR 0008](0008-grants-restrict-agents-not-the-person.md), [ADR 0004](0004-sending-and-writing-granted-per-capability.md)
