# ADR 0030 — a story is written once and published to the networks the person picks

- **Status:** Proposed (2026-12-11). Decided by Pascal in chat as a direction; details open.
- **Scope:** `@curlew/protocol` (a story capability and a publish port), `@curlew/telegram`,
  `@curlew/fediverse` (Pixelfed), `app` (composer, result view).
- **Builds on:** [ADR 0028](0028-features-of-new-content-are-per-person.md) (new content is per
  person), [ADR 0029](0029-the-fediverse-is-a-protocol.md) (the Fediverse backend),
  [ADR 0021](0021-pending-confirmed-and-failed-sends.md) (a send is pending, confirmed or failed),
  [ADR 0004](0004-sending-and-writing-granted-per-capability.md) (writes behind a grant).

## Context

Stories are short-lived posts: a photo or a clip, visible for a day. Pascal's rule: if Curlew supports
Pixelfed stories, it supports the stories of the other protocols too, and the person only chooses where a
story is published.

The first version of this text knew only Telegram and Pixelfed. Four networks Curlew speaks or plans to
speak have them (corrected 2026-12-23):

| Network | What it has | What Curlew has to post one |
|---|---|---|
| Signal | [Stories](https://support.signal.org/hc/en-us/articles/5008009166234-Stories), end-to-end encrypted, for chosen people | nothing yet: the story message and the audience lists, which live in the storage service (#417) |
| WhatsApp | Status, a message to `status@broadcast` | Baileys sends it (`statusJidList` names the audience); Curlew refuses the address today and drops received ones |
| Telegram | [`stories.sendStory`](https://core.telegram.org/method/stories.sendStory) | mtcute has `sendStory` and `canSendStory` |
| Pixelfed | stories outside the Mastodon API | nothing yet: needs the backend of ADR 0029 |

A story has no recipient chat. It goes to an audience, so ADR 0028's "carrier by person" does not
apply directly. The choice here is a set of **accounts**, not one.

## Decision

1. **One composer for every network.** A story is one media item (image or clip) with an optional
   caption and, where the network has it, an alt text. The composer shows only what at least one
   picked target can take; a clip longer than a target's limit is refused for that target by name.

2. **The person picks the targets, per account.** The composer lists every account whose backend
   reports `stories: true`, grouped by network. Nothing is preselected except the account used last
   time. Ticking none disables Publish.

3. **The narrowest audience is the default.** Each target carries its own audience choice, preset to
   the narrowest the network offers (Telegram: contacts only; Pixelfed: followers only, not public). The
   person widens it deliberately, and the audience is spelled out in words next to the account.

4. **Each target is its own send.** Publishing creates one pending story per target (ADR 0021). The
   result list shows confirmed, pending and failed per account, with a retry on the failed ones. One
   failing target never cancels another, and a story is never silently re-sent to a different
   target.

5. **A story is a write and needs a grant.** `<backend>.story` per account, checked like a send,
   because it reaches an audience. An agent never publishes a story unasked; the MCP tool is not part
   of the first version.

6. **Seen and expired stories are not mirrored into chats.** Curlew publishes stories. Reading other
   people's stories is a later, separate decision, because it needs a place in the UI that is not a
   chat.

7. **First target: Telegram**, because the library is there and the account is not at risk. Then Signal, the
   only end-to-end encrypted one besides WhatsApp, once #417 gives Curlew the audience lists; Pixelfed
   with its backend; WhatsApp last, because an unofficial client that posts to an audience is what gets an
   account banned. The shared port is `publishStory(account, media,
   options)` returning a remote id and an expiry time. Other networks join by reporting the
   capability.

## To verify before building

- Telegram: a story of an account without Premium stays 24 hours, and the number per week and month is
  limited by the server's configuration. Verify with `canSendStory` on a real account, and the privacy rules.
- Pixelfed's story endpoints, which sit outside the Mastodon API. GoToSocial has no stories, so the
  live test needs a Pixelfed account.

## Consequences

- Capabilities gain `stories` (manifest) and the per-target audience options.
- The composer needs a result view beyond a toast; it reuses the pending-send list.
- Tests: two fake targets, one failing; an audience default; a clip over the limit; a pinned person
  is irrelevant here, because a story has no person.
