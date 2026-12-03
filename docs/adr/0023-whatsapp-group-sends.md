# ADR 0023 — WhatsApp group chats can be sent to

- **Status:** Accepted (2026-12-03). Part of [#448](https://github.com/JumpLink/curlew/issues/448).
  **Untested against a real WhatsApp group**: the tests drive a fake socket only.
- **Scope:** `@curlew/whatsapp` (`jid.ts`, `guard.ts`, `send.ts`, `client.ts`), `app` (the composer
  block and send target of a WhatsApp group). No schema change, **no daemon wire change**
  (`DAEMON_WIRE_VERSION` stays 10): a group is one more address on the existing send route.
- **Builds on:** [ADR 0004](0004-sending-and-writing-granted-per-capability.md),
  [ADR 0021](0021-pending-confirmed-and-failed-sends.md).

## Decisions

1. **`sendableJid` accepts `<id>@g.us`** (`isGroupJid`: digits, or the old `<creator>-<ts>` form).
   `sendRefusal` follows, since it normalizes through `sendableJid`. Broadcast lists,
   `status@broadcast` and newsletters stay refused by address.
2. **The grant names the group.** The target is `<account>/<id>@g.us`, matched like any address.
   A grant for a person never opens a group, and MCP agents get group sending only through that
   explicit grant. The person's own frontends need no grant (ADR 0008).
3. **Group metadata.** Baileys encrypts a group message with sender keys for every participant,
   so the member list must be current. The connection keeps a map fed by `groups.upsert` and
   `groups.update`, handed to Baileys as `cachedGroupMetadata`; `group-participants.update`
   drops the entry, and a send to a group not in the map fetches `groupMetadata` first (a
   read-only query). A membership change therefore never encrypts for a stale list.
4. **Echo.** Own messages in a group come back with `fromMe` and the group as `remoteJid`. The
   chat id is the group JID itself (`chatId` files groups as sent), and the local echo is keyed
   by the message id as for a direct chat, so `adoptLocalEchoes` / `deliveredTwin` and the
   window's pending-send matching (ADR 0021) work unchanged.
5. **Not in groups yet:** replying to or reacting to *other people's* messages (the quote and
   reaction need the author's `participant`, which the send port does not carry), and read
   sync (a group read receipt would name each sender). Own messages can be replied to and
   reacted to. Refused with a sentence, nothing sent.
6. **Composer.** The send target of a WhatsApp group is the chat id from `chat_cursors`
   (as for Telegram groups); until the index has the row, the composer stays blocked with
   "This WhatsApp group is not ready to send to yet".
